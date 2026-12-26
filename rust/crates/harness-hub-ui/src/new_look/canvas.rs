//! The trial's canvas: the architect of one chat above its helpers, which can be moved and zoomed.
//!
//! It shows where the bars leave room for cards. The lines between the cards, dragging and folding come with the real
//! canvas in step 4 of the plan.

use super::theme::Look;
use super::{Team, card};
use crate::canvas::filter::FilterResult;
use eframe::egui::{self, Painter, Pos2, Rect, Ui, Vec2, pos2, vec2};

/// Around the cards when they are fitted to the window.
const MARGIN: f32 = 20.0;
/// Between two cards, and between the architect and its helpers.
const CARD_GAP: f32 = 16.0;
const ROW_GAP: f32 = 48.0;
const MIN_ZOOM: f32 = 0.25;
const MAX_ZOOM: f32 = 2.0;
/// Fitting may go lower than a person can zoom out, so that many helpers still fit.
const MIN_FIT: f32 = 0.04;
const ZOOM_STEP: f32 = 1.2;
/// Cards that the search or filter leaves out stay where they are, but pale.
const LEFT_OUT: f32 = 0.25;

/// Which part of the canvas the window shows.
pub struct View {
    /// The point of the canvas in the middle of the window.
    center: Pos2,
    zoom: f32,
    /// Whether the cards are fitted to the window on every change. Moving or zooming by hand ends that.
    pub is_following: bool,
}

impl View {
    pub fn new() -> Self {
        Self {
            center: Pos2::ZERO,
            zoom: 1.0,
            is_following: true,
        }
    }

    pub fn zoom_percent(&self) -> i32 {
        (self.zoom * 100.0).round() as i32
    }

    pub fn zoom_in(&mut self) {
        self.zoom_to(self.zoom * ZOOM_STEP);
    }

    pub fn zoom_out(&mut self) {
        self.zoom_to(self.zoom / ZOOM_STEP);
    }

    pub fn zoom_to(&mut self, zoom: f32) {
        // Zooming out from a fit below the limit must not zoom in.
        self.zoom = zoom.clamp(MIN_ZOOM.min(self.zoom), MAX_ZOOM);
        self.is_following = false;
    }

    fn fit(&mut self, content: Rect, room: Vec2) {
        self.center = content.center();
        self.zoom = fit_zoom(content.size(), room);
    }
}

fn fit_zoom(content: Vec2, room: Vec2) -> f32 {
    let room = room - Vec2::splat(2.0 * MARGIN);
    (room.x / content.x)
        .min(room.y / content.y)
        .clamp(MIN_FIT, 1.0)
}

/// Shows the cards of `team` that `shown` names. Returns the id of the one that was clicked.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    team: &Team<'_>,
    shown: &FilterResult,
    selected: Option<&str>,
    view: &mut View,
    now_ms: f64,
) -> Option<String> {
    let room = ui.available_size();
    let mut cards = vec![card::Card {
        node: team.lead,
        crew: &team.crew[..],
        selected,
    }];
    cards.extend(team.crew.iter().map(|&node| card::Card {
        node,
        crew: &[],
        selected,
    }));
    let sizes: Vec<Vec2> = cards
        .iter()
        .map(|one| card::size(ui.painter(), one))
        .collect();
    let places = arrange(&sizes, room);
    let content = places
        .iter()
        .copied()
        .reduce(Rect::union)
        .expect("the architect is always there");
    if view.is_following {
        view.fit(content, room);
    }
    let mut part = Rect::from_center_size(view.center, room / view.zoom);
    let scene = egui::Scene::new().zoom_range(MIN_ZOOM.min(view.zoom)..=MAX_ZOOM);
    let output = scene.show(ui, &mut part, |ui| {
        let mut clicked = None;
        for (card, place) in cards.iter().zip(&places) {
            let is_left_out = !shown.matches.contains(&card.node.id);
            let one = ui.scope(|ui| {
                if is_left_out {
                    ui.set_opacity(LEFT_OUT);
                }
                card::show(ui, look, place.min, card, now_ms)
            });
            clicked = clicked.or(one.inner);
        }
        clicked
    });
    if output.response.changed() && part.is_positive() {
        view.center = part.center();
        view.zoom = room.x / part.width();
        view.is_following = false;
    }
    output.inner
}

/// The architect on top, its helpers in as many rows as show them largest in `room`.
fn arrange(sizes: &[Vec2], room: Vec2) -> Vec<Rect> {
    let mut best = None;
    let mut best_zoom = 0.0;
    for columns in column_counts(sizes.len() - 1) {
        let places = rows(sizes, columns);
        let size = places
            .iter()
            .copied()
            .reduce(Rect::union)
            .map_or(Vec2::ZERO, |all| all.size());
        let zoom = fit_zoom(size, room);
        if zoom > best_zoom {
            (best, best_zoom) = (Some(places), zoom);
        }
    }
    best.unwrap_or_else(|| rows(sizes, 1))
}

/// The smallest number of columns for each possible number of rows, largest first. More columns with as many rows are
/// wider and hardly lower, and trying them all would take a noticeable time with thousands of helpers.
fn column_counts(helpers: usize) -> Vec<usize> {
    let mut counts: Vec<usize> = (1..=helpers).map(|rows| helpers.div_ceil(rows)).collect();
    counts.dedup();
    counts
}

fn rows(sizes: &[Vec2], columns: usize) -> Vec<Rect> {
    let lead = sizes[0];
    let mut places = vec![Rect::from_min_size(
        pos2(-(lead.x / 2.0).round(), 0.0),
        lead,
    )];
    let mut top = lead.y + ROW_GAP;
    for row in sizes[1..].chunks(columns) {
        let width = row.iter().map(|size| size.x + CARD_GAP).sum::<f32>() - CARD_GAP;
        let mut left = -(width / 2.0).round();
        for &size in row {
            places.push(Rect::from_min_size(pos2(left, top), size));
            left += size.x + CARD_GAP;
        }
        top += row.iter().map(|size| size.y).fold(0.0, f32::max) + CARD_GAP;
    }
    places
}

/// What the canvas says instead of cards.
pub fn show_note(ui: &mut Ui, look: &Look, title: &str, body: &str) {
    use super::theme::{PAGE_TITLE, TEXT, layout};
    let area = ui.max_rect();
    let width = (area.width() - 2.0 * MARGIN).min(420.0);
    let title = layout(ui.painter(), title, PAGE_TITLE, look.fg, width, 2);
    let body = layout(ui.painter(), body, TEXT, look.fg2, width, 4);
    let height = title.size().y + 6.0 + body.size().y;
    let mut top = area.center().y - height / 2.0;
    for text in [title, body] {
        let size = text.size();
        let at = pos2(area.center().x - size.x / 2.0, top).round();
        ui.allocate_rect(Rect::from_min_size(at, size), egui::Sense::hover())
            .widget_info(|| {
                egui::WidgetInfo::labeled(egui::Role::Label, true, text.job.text.as_str())
            });
        super::paint_text(ui.painter(), at, text);
        top += size.y + 6.0;
    }
}

/// One soft light from above the middle: `lit` there, `canvas` at the edges.
pub fn paint_light(painter: &Painter, area: Rect, look: &Look) {
    const EDGES: u32 = 64;
    let center = pos2(area.center().x, area.top() + area.height() * 0.28);
    let radius = vec2(area.width() * 0.75, area.height() * 0.8);
    let mut mesh = egui::Mesh::default();
    mesh.colored_vertex(center, look.lit);
    for edge in 0..EDGES {
        let angle = edge as f32 / EDGES as f32 * std::f32::consts::TAU;
        let point: Pos2 = center + radius * vec2(angle.cos(), angle.sin());
        mesh.colored_vertex(point, look.canvas);
        mesh.add_triangle(0, edge + 1, (edge + 1) % EDGES + 1);
    }
    painter.add(egui::Shape::mesh(mesh));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zoom_of(places: &[Rect], room: Vec2) -> f32 {
        let all = places.iter().copied().reduce(Rect::union).unwrap();
        fit_zoom(all.size(), room)
    }

    #[test]
    fn the_cards_are_about_as_large_as_any_number_of_columns_allows() {
        for helpers in 0..=40 {
            let mut sizes = vec![vec2(300.0, 220.0)];
            sizes.extend((0..helpers).map(|index| vec2(264.0, 134.0 + (index % 3) as f32 * 16.0)));
            for room in [vec2(260.0, 200.0), vec2(700.0, 500.0), vec2(1900.0, 900.0)] {
                let best = (1..=helpers.max(1))
                    .map(|columns| zoom_of(&rows(&sizes, columns), room))
                    .fold(0.0, f32::max);
                let zoom = zoom_of(&arrange(&sizes, room), room);
                assert!(
                    zoom >= best * 0.95,
                    "{zoom} not {best}: {helpers} in {room}"
                );
            }
        }
    }

    #[test]
    fn thousands_of_helpers_need_only_a_few_tries() {
        assert!(column_counts(0).is_empty());
        assert_eq!(column_counts(5), [5, 3, 2, 1]);
        assert!(column_counts(10_000).len() <= 200);
        assert_eq!(
            arrange(&vec![vec2(264.0, 134.0); 10_001], vec2(900.0, 600.0)).len(),
            10_001
        );
    }
}
