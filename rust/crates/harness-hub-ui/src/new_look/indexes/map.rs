//! The map of one index: it draws the points, and turns, zooms and finds a piece.

use super::super::controls::{Button, focus_ring_inside};
use super::super::theme::{Look, MONO, SMALL, layout};
use super::super::{icon, motion, paint_text};
use super::model::{self, IndexMap, PieceFacts, View};
use eframe::egui::{
    Color32, Context, Event, EventFilter, Id, InputState, Key, Mesh, MouseWheelSource,
    MouseWheelUnit, Painter, PointerButton, Pos2, Rect, Response, Role, Sense, Stroke, StrokeKind,
    Ui, Vec2, WidgetInfo, pos2, vec2,
};

pub const RADIUS: u8 = 10;
/// How near to a point the pointer has to be.
const REACH: f64 = 9.0;
const KEY_TURN: f64 = 24.0;
const KEY_ZOOM: f64 = 1.25;
/// A button that is held down begins to go on after this time, and then takes so long for a whole step.
const HOLD_DELAY: f64 = 0.3;
const HOLD_STEP: f64 = 0.13;
const WHEEL_ZOOM: f64 = 0.0015;
/// What the browser's page makes of the pixels of a pinch.
const PINCH_ZOOM: f64 = 0.01;
/// After so many seconds without it the wheel or the trackpad starts anew.
const WHEEL_PAUSE: f64 = 0.2;
const STRAND_OPACITY: f32 = 0.45;
const TWIG_OPACITY: f32 = 0.3;
const MIDDLE_RADIUS: f32 = 4.5;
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
    /// The button that is held down, and how many steps it has gone on by itself.
    held: Option<(Id, f64)>,
    /// Whether two fingers were on the map since the press began. Then it is no click.
    was_pinched: bool,
    wheel: Wheel,
    /// The answer that the numbers of the pieces belong to.
    revision: u64,
    /// See [`model::project_points`], for the view and size in `drawn`.
    points: Vec<f32>,
    /// The numbers of the points that are drawn, the farthest first.
    order: Vec<usize>,
    drawn: Option<(View, Vec2)>,
}

/// Two fingers on a trackpad and the wheel of a mouse send the same events. How they start tells them apart.
struct Wheel {
    last: f64,
    is_mouse: bool,
}

impl Default for Wheel {
    fn default() -> Self {
        Self {
            last: f64::NEG_INFINITY,
            is_mouse: false,
        }
    }
}

impl Wheel {
    /// How far the fingers or the wheel went since the frame before, in the browser's pixels, and how
    /// much they zoomed with Ctrl. This is how Windows sends a pinch, too.
    fn hear(&mut self, input: &InputState, step: f32) -> (Vec2, f64) {
        let mut moved = Vec2::ZERO;
        let mut factor = 1.0;
        for event in &input.events {
            let Event::MouseWheel {
                unit,
                delta,
                source,
                modifiers,
                ..
            } = event
            else {
                continue;
            };
            if *delta == Vec2::ZERO {
                continue; // the start or the end of a gesture
            }
            let by = match unit {
                MouseWheelUnit::Point => *delta,
                _ => *delta * step,
            };
            if modifiers.command || modifiers.ctrl {
                let zoom = (f64::from(by.y) * PINCH_ZOOM).exp();
                factor *= zoom.clamp(1.0 / KEY_ZOOM, KEY_ZOOM); // a notch of a mouse is a large pinch
                continue;
            }
            if input.time - self.last > WHEEL_PAUSE {
                // The wheel goes in whole notches. Fingers hardly ever start with exactly one.
                let is_notch =
                    *unit != MouseWheelUnit::Point && delta.x == 0.0 && delta.y.fract() == 0.0;
                self.is_mouse = match source {
                    MouseWheelSource::Wheel => true,
                    MouseWheelSource::Unknown => is_notch,
                    _ => false,
                };
            }
            self.last = input.time;
            moved += by;
        }
        (moved, factor)
    }
}

/// As the camera counts.
fn pair(of: Vec2) -> [f64; 2] {
    [of.x.into(), of.y.into()]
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

    /// Whoever turns the map ends its opening turn. A glide goes on until somebody moves the middle too.
    fn look_from(&mut self, view: View) {
        if matches!(self.motion, Motion::Opening(_)) || view.middle != self.view.middle {
            self.motion = Motion::Still;
        }
        self.view = view;
    }

    /// The piece nearest to the place stays where it is.
    fn zoom_to(&mut self, place: Vec2, factor: f64, view: View, size: [f64; 2]) {
        let nearest = self.piece_at(place, f64::INFINITY);
        let depth_size = nearest.map_or(1.0, |piece| self.points[piece * 4 + 2].into());
        self.look_from(model::zoom_at(view, factor, pair(place), depth_size, size));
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
        self.paint(&painter, look, map, rect, hovered.map(|(_, piece)| piece));
        focus_ring_inside(ui, look, &response);
        if let Some((at, piece)) = hovered {
            paint_label(&painter, look, &map.piece_facts(piece), at, rect);
        }
        self.show_tools(ui, look, rect);
    }

    /// With Shift the map moves instead of turning.
    fn turn_or_move(&mut self, ui: &Ui, by: Vec2, size: [f64; 2]) {
        let [right, down] = pair(by);
        self.look_from(if ui.input(|input| input.modifiers.shift) {
            model::move_view(self.view, right, down, size)
        } else {
            model::turn_view(self.view, right, down)
        });
    }

    /// Dragging and two fingers on a trackpad turn the map. Two fingers on the
    /// screen move and zoom it. The wheel of a mouse and a pinch zoom to the pointer.
    fn hear_pointer(&mut self, ui: &Ui, map: &IndexMap, response: &Response) {
        let size = pair(response.rect.size());
        let (is_shifted, is_pressed, touch) = ui.input(|input| {
            let is_pressed = input.pointer.primary_pressed();
            (input.modifiers.shift, is_pressed, input.multi_touch())
        });
        self.was_pinched &= !is_pressed;
        if response.is_pointer_button_down_on() {
            response.request_focus();
            self.look_from(self.view);
            self.was_pinched |= touch.is_some();
        }
        if let Some(touch) = touch.filter(|_| response.is_pointer_button_down_on()) {
            let [right, down] = pair(touch.translation_delta);
            let moved = model::move_view(self.view, right, down, size);
            let middle = touch.center_pos - response.rect.min;
            // Two fingers that egui sees in one place have no zoom, and it says NaN.
            let factor = Some(touch.zoom_delta).filter(|factor| factor.is_normal());
            self.zoom_to(middle, factor.unwrap_or(1.0).into(), moved, size);
            return;
        }
        if response.dragged_by(PointerButton::Primary) {
            self.turn_or_move(ui, response.drag_delta(), size);
        }
        if response.clicked()
            && !self.was_pinched
            && let Some(at) = response.interact_pointer_pos()
        {
            self.choose(ui.ctx(), map, self.piece_at(at - response.rect.min, REACH));
        }
        let pointer = ui.input(|input| input.pointer.hover_pos());
        if let Some(at) = pointer.filter(|_| ui.rect_contains_pointer(response.rect)) {
            let step = ui
                .ctx()
                .options(|options| options.input_options.line_scroll_speed);
            let (moved, scrolled, mut factor) = ui.input_mut(|input| {
                let scrolled = std::mem::take(&mut input.smooth_scroll_delta); // else the page scrolls too
                let (moved, factor) = self.wheel.hear(input, step);
                let pinched = f64::from(input.zoom_delta());
                (moved, f64::from(scrolled.y), factor * pinched)
            });
            if self.wheel.is_mouse && !is_shifted {
                factor *= (scrolled * WHEEL_ZOOM).exp();
            } else if moved != Vec2::ZERO {
                self.turn_or_move(ui, moved, size);
            }
            if factor != 1.0 {
                self.zoom_to(at - response.rect.min, factor, self.view, size);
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
        let is_pressed = |key| ui.input(|input| input.key_pressed(key));
        for (key, way) in [
            (Key::ArrowLeft, Vec2::LEFT),
            (Key::ArrowRight, Vec2::RIGHT),
            (Key::ArrowUp, Vec2::UP),
            (Key::ArrowDown, Vec2::DOWN),
        ] {
            if is_pressed(key) {
                self.turn_or_move(ui, way * KEY_TURN as f32, pair(response.rect.size()));
            }
        }
        for (key, factor) in [
            (Key::Plus, KEY_ZOOM),
            (Key::Equals, KEY_ZOOM),
            (Key::Minus, 1.0 / KEY_ZOOM),
        ] {
            if is_pressed(key) {
                self.look_from(model::zoom_view(self.view, factor));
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
        rect: Rect,
        hovered: Option<usize>,
    ) {
        let (origin, size) = (rect.min, rect.size());
        let dot_radius = model::dot_radius(self.points.len() / 4, self.view.zoom) as f32;
        // Each point with its place, radius and depth. One too close to the eye has no radius.
        let dot = |piece: usize| {
            let point = &self.points[piece * 4..piece * 4 + 4];
            let at = origin + vec2(point[0], point[1]);
            (at, point[2] * dot_radius, point[3])
        };
        let near = self
            .chosen
            .map_or(&[][..], |piece| map.closest_pieces(piece));
        let paint_dots = |pieces: &[usize]| {
            for &piece in pieces {
                let (at, radius, depth) = dot(piece);
                let group = map.group_of(piece);
                let mut opacity = 0.35 + 0.65 * depth;
                if self.pressed.is_some_and(|pressed| pressed != group) {
                    opacity *= FADE;
                } else if self.chosen.is_some_and(|chosen| chosen != piece)
                    && !near.contains(&piece)
                {
                    opacity *= QUIET;
                }
                painter.circle_filled(at, radius, look.map[group].gamma_multiply(opacity));
            }
        };
        let middle = model::project_points(&[0.0; 3], &self.view, size.x, size.y);
        let is_behind = |&piece: &usize| self.points[piece * 4 + 3] < middle[3];
        let (back, front) = self.order.split_at(self.order.partition_point(is_behind));
        paint_dots(back);
        self.paint_lines(painter, look, map, origin, size, &middle);
        paint_dots(front);
        if middle[2] > 0.0 {
            let at = origin + vec2(middle[0], middle[1]);
            painter.circle_filled(at, MIDDLE_RADIUS + 2.0, look.canvas);
            painter.circle_filled(at, MIDDLE_RADIUS, look.fg);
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

    /// The lines from the middle to every piece: the strands, and from the end of each one to its pieces.
    fn paint_lines(
        &self,
        painter: &Painter,
        look: &Look,
        map: &IndexMap,
        origin: Pos2,
        size: Vec2,
        middle: &[f32],
    ) {
        let [vias, ends] = [&map.strands.via, &map.strands.end]
            .map(|places| model::project_points(places, &self.view, size.x, size.y));
        let quiet = if self.chosen.is_some() { QUIET } else { 1.0 };
        let colour = |strand: usize, opacity: f32| {
            let group = map.strands.group[strand];
            let is_faded = self.pressed.is_some_and(|pressed| pressed != group);
            look.map[group].gamma_multiply(opacity * if is_faded { FADE } else { quiet })
        };
        let mut lines = Mesh::default();
        let reach = 1.0 / painter.pixels_per_point();
        for strand in 0..map.strands.group.len() {
            let curve = model::strand_curve(middle, &vias, &ends, strand);
            let curve: Vec<Pos2> = curve.into_iter().map(|at| origin + at.into()).collect();
            add_line(&mut lines, &curve, reach, colour(strand, STRAND_OPACITY));
        }
        for (point, &strand) in self.points.as_chunks::<4>().0.iter().zip(&map.strand) {
            let end = &ends[strand * 4..];
            if point[2] > 0.0 && end[2] > 0.0 {
                let line = [vec2(end[0], end[1]), vec2(point[0], point[1])].map(|at| origin + at);
                add_line(&mut lines, &line, reach, colour(strand, TWIG_OPACITY));
            }
        }
        painter.add(lines);
    }

    /// The arrows lie around the button for the whole map, and the zoom beside the upper one.
    fn show_tools(&mut self, ui: &mut Ui, look: &Look, rect: Rect) {
        type Change = fn(View, f64) -> View;
        let movers: [(_, _, _, Change); 6] = [
            (icon::MINUS, "Zoom out", (0, 0), |view, steps| {
                model::zoom_view(view, KEY_ZOOM.powf(-steps))
            }),
            (icon::CARET_UP, "Turn up", (1, 0), |view, steps| {
                model::turn_view(view, 0.0, -KEY_TURN * steps)
            }),
            (icon::PLUS, "Zoom in", (2, 0), |view, steps| {
                model::zoom_view(view, KEY_ZOOM.powf(steps))
            }),
            (icon::CARET_LEFT, "Turn left", (0, 1), |view, steps| {
                model::turn_view(view, -KEY_TURN * steps, 0.0)
            }),
            (icon::CARET_RIGHT, "Turn right", (2, 1), |view, steps| {
                model::turn_view(view, KEY_TURN * steps, 0.0)
            }),
            (icon::CARET_DOWN, "Turn down", (1, 2), |view, steps| {
                model::turn_view(view, 0.0, KEY_TURN * steps)
            }),
        ];
        let show = |ui: &mut Ui, icon, name, (column, row): (u8, u8)| {
            let button = Button::icon(icon, name).small().on_raised();
            let size = button.size(ui);
            let first = rect.right() - TOOL_MARGIN - 3.0 * size.x - 2.0 * TOOL_GAP;
            let at = pos2(
                first + f32::from(column) * (size.x + TOOL_GAP),
                rect.top() + TOOL_MARGIN + f32::from(row) * (size.y + TOOL_GAP),
            );
            let edge = Stroke::new(1.0, look.line);
            let place = Rect::from_min_size(at, size);
            ui.painter()
                .rect(place, 6, look.card, edge, StrokeKind::Inside);
            button.show_at(ui, look, at)
        };
        let (now, is_down) = ui.input(|input| (input.time, input.pointer.primary_down()));
        for (index, (icon, name, place, change)) in movers.into_iter().enumerate() {
            if index == 4 && show(ui, icon::FIT, "Show the whole map", (1, 1)).clicked() {
                self.show_all();
                ui.ctx().request_repaint();
            }
            let button = show(ui, icon, name, place);
            // After 0.8 seconds egui forgets the button, because it is no click any more.
            let held = self.held.filter(|(id, _)| *id == button.id);
            if is_down && (held.is_some() || button.is_pointer_button_down_on()) {
                let start = ui.input(|input| input.pointer.press_start_time());
                let steps = (now - start.unwrap_or(now) - HOLD_DELAY).max(0.0) / HOLD_STEP;
                let before = held.map_or(0.0, |(_, steps)| steps);
                if button.contains_pointer() {
                    self.look_from(change(self.view, steps - before));
                }
                self.held = Some((button.id, steps));
                ui.ctx().request_repaint();
            } else if button.clicked() && held.is_none_or(|(_, steps)| steps == 0.0) {
                self.look_from(change(self.view, 1.0));
                ui.ctx().request_repaint();
            }
        }
        if !is_down {
            self.held = None;
        }
    }
}

/// Adds a line that is one pixel wide and soft on both sides. egui can draw lines too, but thousands of them
/// take it several times as long.
fn add_line(mesh: &mut Mesh, line: &[Pos2], reach: f32, colour: Color32) {
    for (index, &at) in line.iter().enumerate() {
        let along = line[(index + 1).min(line.len() - 1)] - line[index.saturating_sub(1)];
        let side = along.normalized().rot90() * reach;
        let first = mesh.vertices.len() as u32;
        mesh.colored_vertex(at - side, Color32::TRANSPARENT);
        mesh.colored_vertex(at, colour);
        mesh.colored_vertex(at + side, Color32::TRANSPARENT);
        if index > 0 {
            for corner in [first - 3, first - 2] {
                mesh.add_triangle(corner, corner + 1, corner + 3);
                mesh.add_triangle(corner + 1, corner + 3, corner + 4);
            }
        }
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
