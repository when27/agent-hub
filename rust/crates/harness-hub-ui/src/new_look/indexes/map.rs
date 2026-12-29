//! The map of one index: it draws the points, and turns, zooms and finds a piece.

use super::super::controls::{Button, focus_ring_inside};
use super::super::theme::{Look, MONO, SMALL, layout};
use super::super::{icon, motion, paint_text};
use super::model::{self, IndexMap, PieceFacts, View};
use eframe::egui::{
    Context, EventFilter, Id, Key, Painter, PointerButton, Pos2, Rect, Response, Role, Sense,
    Stroke, StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};

pub const RADIUS: u8 = 10;
const DOT_RADIUS: f32 = 1.7;
/// How near to a point the pointer has to be.
const REACH: f64 = 9.0;
const KEY_TURN: f64 = 24.0;
const KEY_ZOOM: f64 = 1.25;
/// A step of the wheel is 40 points here and 100 pixels in the browser, where this is 0.0015.
const WHEEL_ZOOM: f64 = 0.00375;
const GLIDE_MS: f64 = 350.0;
/// What a point keeps of its opacity while another folder is pressed, or while a piece is chosen that it isn't close to.
const FADE: f32 = 0.12;
const QUIET: f32 = 0.35;
const TOOL_MARGIN: f32 = 8.0;
const TOOL_GAP: f32 = 4.0;
const LABEL_WIDTH: f32 = 380.0;
const LABEL_MARGIN: Vec2 = vec2(8.0, 5.0);

/// What moves the map by itself, with egui's seconds at its start.
#[derive(Default)]
enum Motion {
    /// Nobody has seen the map yet. When it shows, it turns round once.
    #[default]
    Unseen,
    Opening(f64),
    Gliding {
        from: [f64; 3],
        goal: [f64; 3],
        since: f64,
    },
    Still,
}

#[derive(Default)]
pub struct Map {
    pub view: View,
    motion: Motion,
    pub chosen: Option<usize>,
    /// The number of the folder that alone keeps its colour.
    pub pressed: Option<usize>,
    /// The answer that the numbers of the pieces belong to.
    revision: u64,
    /// See [`model::project_points`], for the view and size in `drawn`.
    points: Vec<f32>,
    /// The numbers of the points that are drawn, the farthest first.
    order: Vec<usize>,
    drawn: Option<(View, Vec2)>,
}

/// The window shows one map. The buttons below it give it the keyboard.
pub fn id() -> Id {
    Id::unique("index-map")
}

impl Map {
    /// Brings a piece to the middle. Without one, the middle of the map comes back.
    pub fn choose(&mut self, ctx: &Context, map: &IndexMap, piece: Option<usize>) {
        if piece == self.chosen {
            return;
        }
        self.chosen = piece;
        self.glide_to(ctx, piece.map_or([0.0; 3], |piece| map.middle_of(piece)));
    }

    fn glide_to(&mut self, ctx: &Context, goal: [f64; 3]) {
        if motion::is_reduced(ctx) {
            self.view.middle = goal;
            self.motion = Motion::Still;
        } else {
            let from = self.view.middle;
            let since = ctx.input(|input| input.time);
            self.motion = Motion::Gliding { from, goal, since };
        }
        ctx.request_repaint();
    }

    fn step(&mut self, ctx: &Context) {
        let now = ctx.input(|input| input.time);
        match self.motion {
            Motion::Still => return,
            Motion::Unseen if motion::is_reduced(ctx) => self.motion = Motion::Still,
            Motion::Unseen => self.motion = Motion::Opening(now),
            Motion::Opening(since) => {
                let passed_ms = (now - since) * 1000.0;
                self.view.turn = model::start_view().turn + model::opening_turn(passed_ms);
                if passed_ms >= model::OPENING_MS {
                    self.motion = Motion::Still;
                }
            }
            Motion::Gliding { from, goal, since } => {
                let share = ((now - since) * 1000.0 / GLIDE_MS).min(1.0);
                self.view = model::glide_view(self.view, from, goal, share);
                if share >= 1.0 {
                    self.motion = Motion::Still;
                }
            }
        }
        ctx.request_repaint();
    }

    /// Whoever moves the map ends its opening turn.
    fn look_from(&mut self, view: View) {
        self.view = view;
        if matches!(self.motion, Motion::Opening(_)) {
            self.motion = Motion::Still;
        }
    }

    fn show_all(&mut self) {
        self.chosen = None;
        self.motion = Motion::Still;
        self.view = model::start_view();
    }

    pub fn show(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        name: &str,
        map: &IndexMap,
        revision: u64,
        rect: Rect,
    ) {
        if self.revision != revision {
            self.revision = revision;
            // The points, the pieces and the folders have the numbers of the map before.
            self.drawn = None;
            self.points.clear();
            self.pressed = None;
            self.choose(ui.ctx(), map, None);
        }
        let response = ui.interact(rect, id(), Sense::click_and_drag());
        response.widget_info(|| WidgetInfo::labeled(Role::Image, true, format!("Map of {name}")));
        ui.ctx().accesskit_node_builder(id(), |node| {
            node.set_description(format!("{} {}", map.lead(), model::HINT))
        });
        self.hear_pointer(ui, map, &response);
        self.hear_keys(ui, map, &response);
        self.step(ui.ctx());
        self.project(map, rect.size());

        let painter = ui.painter_at(rect);
        // Else pieces only rush past the pointer.
        let is_still = !response.dragged() && !matches!(self.motion, Motion::Gliding { .. });
        let pointer = response.hover_pos().filter(|_| is_still);
        let hovered = pointer.and_then(|at| Some((at, self.piece_at(at - rect.min, REACH)?)));
        self.paint(
            &painter,
            look,
            map,
            rect.min,
            hovered.map(|(_, piece)| piece),
        );
        focus_ring_inside(ui, look, &response);
        if let Some((at, piece)) = hovered {
            paint_label(&painter, look, &map.piece_facts(piece), at, rect);
        }
        self.show_tools(ui, look, rect);
    }

    fn hear_pointer(&mut self, ui: &Ui, map: &IndexMap, response: &Response) {
        if response.is_pointer_button_down_on() {
            response.request_focus();
            self.look_from(self.view);
        }
        if response.dragged_by(PointerButton::Primary) {
            let moved = response.drag_delta();
            self.look_from(model::turn_view(self.view, moved.x.into(), moved.y.into()));
        }
        if response.clicked()
            && let Some(at) = response.interact_pointer_pos()
        {
            self.choose(ui.ctx(), map, self.piece_at(at - response.rect.min, REACH));
        }
        if ui.rect_contains_pointer(response.rect) {
            let (scrolled, pinched) = ui.input_mut(|input| {
                let scrolled = std::mem::take(&mut input.smooth_scroll_delta); // else the page scrolls too
                (f64::from(scrolled.y), f64::from(input.zoom_delta()))
            });
            if scrolled != 0.0 || pinched != 1.0 {
                let factor = (scrolled * WHEEL_ZOOM).exp() * pinched;
                self.look_from(model::zoom_view(self.view, factor));
            }
        }
    }

    fn hear_keys(&mut self, ui: &Ui, map: &IndexMap, response: &Response) {
        if !response.has_focus() {
            return;
        }
        let filter = EventFilter {
            horizontal_arrows: true,
            vertical_arrows: true,
            escape: self.chosen.is_some(), // else it takes the keyboard away from the map, as everywhere
            ..Default::default()
        };
        ui.memory_mut(|memory| memory.set_focus_lock_filter(response.id, filter));
        let view = self.view;
        let steps = [
            (Key::ArrowLeft, model::turn_view(view, -KEY_TURN, 0.0)),
            (Key::ArrowRight, model::turn_view(view, KEY_TURN, 0.0)),
            (Key::ArrowUp, model::turn_view(view, 0.0, -KEY_TURN)),
            (Key::ArrowDown, model::turn_view(view, 0.0, KEY_TURN)),
            (Key::Plus, model::zoom_view(view, KEY_ZOOM)),
            (Key::Equals, model::zoom_view(view, KEY_ZOOM)),
            (Key::Minus, model::zoom_view(view, 1.0 / KEY_ZOOM)),
        ];
        let is_pressed = |key| ui.input(|input| input.key_pressed(key));
        for (key, view) in steps {
            if is_pressed(key) {
                self.look_from(view);
            }
        }
        if is_pressed(Key::Num0) || is_pressed(Key::Home) {
            self.show_all();
        }
        if is_pressed(Key::Enter) && !self.points.is_empty() {
            let middle = response.rect.size() / 2.0;
            self.choose(ui.ctx(), map, self.piece_at(middle, f64::INFINITY));
        }
        if is_pressed(Key::Escape) {
            self.choose(ui.ctx(), map, None);
        }
    }

    fn project(&mut self, map: &IndexMap, size: Vec2) {
        if self.drawn == Some((self.view, size)) {
            return;
        }
        self.drawn = Some((self.view, size));
        self.points = model::project_points(&map.places, &self.view, size.x, size.y);
        let points = &self.points;
        self.order.clear();
        self.order
            .extend((0..points.len() / 4).filter(|piece| points[piece * 4 + 2] > 0.0));
        self.order
            .sort_unstable_by(|left, right| points[left * 4 + 3].total_cmp(&points[right * 4 + 3]));
    }

    fn piece_at(&self, place: Vec2, reach: f64) -> Option<usize> {
        let found = model::nearest_point(&self.points, place.x.into(), place.y.into(), reach);
        usize::try_from(found).ok()
    }

    fn paint(
        &self,
        painter: &Painter,
        look: &Look,
        map: &IndexMap,
        origin: Pos2,
        hovered: Option<usize>,
    ) {
        let dot_radius = DOT_RADIUS * (self.view.zoom.sqrt() as f32).min(2.2);
        // Each point with its place, radius and depth. One too close to the eye has no radius.
        let dot = |piece: usize| {
            let point = &self.points[piece * 4..piece * 4 + 4];
            let at = origin + vec2(point[0], point[1]);
            (at, point[2] * dot_radius, point[3])
        };
        let near = self
            .chosen
            .map_or(&[][..], |piece| map.closest_pieces(piece));
        for &piece in &self.order {
            let (at, radius, depth) = dot(piece);
            let group = map.group_of(piece);
            let mut opacity = 0.35 + 0.65 * depth;
            if self.pressed.is_some_and(|pressed| pressed != group) {
                opacity *= FADE;
            } else if self.chosen.is_some_and(|chosen| chosen != piece) && !near.contains(&piece) {
                opacity *= QUIET;
            }
            painter.circle_filled(at, radius, look.map[group].gamma_multiply(opacity));
        }
        let ring = |piece: usize, gap: f32, stroke: Stroke| {
            let (at, radius, _) = dot(piece);
            if radius > 0.0 {
                painter.circle_stroke(at, radius + gap, stroke);
            }
        };
        if let Some(chosen) = self.chosen {
            let line = Stroke::new(1.0, look.accent_line.gamma_multiply(0.6));
            let (from, radius, _) = dot(chosen);
            for &piece in near {
                let (to, near_radius, _) = dot(piece);
                if radius > 0.0 && near_radius > 0.0 {
                    painter.line_segment([from, to], line);
                }
                ring(piece, 2.5, Stroke::new(1.0, look.accent_line));
            }
            ring(chosen, 4.0, Stroke::new(2.0, look.accent_line));
        }
        if let Some(piece) = hovered {
            ring(piece, 3.0, Stroke::new(1.5, look.fg));
        }
    }

    fn show_tools(&mut self, ui: &mut Ui, look: &Look, rect: Rect) {
        let mut right = rect.right() - TOOL_MARGIN;
        let tools = [
            (icon::FIT, "Show the whole map"),
            (icon::MINUS, "Zoom out"),
            (icon::PLUS, "Zoom in"),
        ];
        let clicked = tools.map(|(icon, name)| {
            let button = Button::icon(icon, name).small().on_raised();
            let size = button.size(ui);
            let at = pos2(right - size.x, rect.top() + TOOL_MARGIN);
            right = at.x - TOOL_GAP;
            let place = Rect::from_min_size(at, size);
            let edge = Stroke::new(1.0, look.line);
            ui.painter()
                .rect(place, 6, look.card, edge, StrokeKind::Inside);
            button.show_at(ui, look, at).clicked()
        });
        match clicked {
            [true, ..] => self.show_all(),
            [_, true, _] => self.look_from(model::zoom_view(self.view, 1.0 / KEY_ZOOM)),
            [.., true] => self.look_from(model::zoom_view(self.view, KEY_ZOOM)),
            _ => return,
        }
        ui.ctx().request_repaint();
    }
}

/// What the piece under the pointer is, beside it and never outside of the map.
fn paint_label(painter: &Painter, look: &Look, facts: &PieceFacts, pointer: Pos2, map: Rect) {
    let room = LABEL_WIDTH.min(map.width() - 2.0 * LABEL_MARGIN.x);
    let mut lines = vec![layout(painter, &facts.place, MONO, look.fg, room, 1)];
    if !facts.name.is_empty() {
        lines.push(layout(painter, &facts.name, SMALL, look.fg2, room, 1));
    }
    let width = lines.iter().map(|line| line.size().x).fold(0.0, f32::max);
    let height: f32 = lines.iter().map(|line| line.size().y).sum();
    let size = vec2(width, height) + 2.0 * LABEL_MARGIN;
    let at = (pointer + Vec2::splat(12.0))
        .min(map.max - size)
        .max(map.min)
        .round();
    let edge = Stroke::new(1.0, look.line);
    let place = Rect::from_min_size(at, size);
    painter.rect(place, 6, look.card, edge, StrokeKind::Inside);
    let mut at = at + LABEL_MARGIN;
    for line in lines {
        let line_height = line.size().y;
        paint_text(painter, at.round(), line);
        at.y += line_height;
    }
}
