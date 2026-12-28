//! The filter bar: a search field, one pill per role that is on the canvas, and a counter while filtering.

use super::super::badge::{Corners, role_badge};
use super::super::controls::{Field, HEIGHT, RADIUS, arrow_step, choice_info, focus_ring, list};
use super::super::theme::{Icon, Look, MEDIUM, SMALL, STRONG, layout};
use super::super::{icon, motion, paint_text};
use super::{Action, paint_edge, side_of};
use crate::canvas::filter::{FilterPill, FilterResult, evaluate, matches_node};
use crate::state::{NodeRole, Tree};
use eframe::egui::{
    Align, Color32, CursorIcon, Key, Layout, Painter, Rect, Role, Sense, Ui, UiBuilder, Vec2,
    WidgetInfo, pos2, vec2,
};

const SEARCH_WIDTH: f32 = 210.0;
const SEARCH_NARROW_BAR: f32 = 420.0;
const SEARCH_MIN: f32 = 90.0;
const SEARCH_TO_FILTERS: f32 = 12.0;
const FILTER_SIDE: f32 = 9.0;
const FILTER_GAP: f32 = 2.0;
const BADGE: f32 = 22.0;
const BADGE_GAP: f32 = 7.0;
const ICON: f32 = 16.0;
const COUNTER_GAP: f32 = 12.0;
const LIST_FROM_WINDOW: f32 = 820.0;
const LIST_MIN: f32 = 90.0;
const LIST_MAX: f32 = 190.0;

/// All that can be offered, in the order of the page.
pub const FILTERS: [FilterPill; 10] = [
    FilterPill::All,
    FilterPill::Reader,
    FilterPill::Planner,
    FilterPill::Implementor,
    FilterPill::Auditor,
    FilterPill::TestWriter,
    FilterPill::Merger,
    FilterPill::Debloater,
    FilterPill::Panel,
    FilterPill::Failed,
];

/// The filters to show, in page order, with how many cards each one keeps.
///
/// `All` is always there, and a filter that is chosen stays even when no card matches it.
pub(super) fn choices(trees: &[Tree], chosen: FilterPill) -> Vec<(FilterPill, usize)> {
    FILTERS
        .into_iter()
        .filter_map(|pill| {
            let count = trees
                .iter()
                .flat_map(|tree| tree.nodes.iter())
                .filter(|node| matches_node(node, "", pill))
                .count();
            (pill == FilterPill::All || pill == chosen || count > 0).then_some((pill, count))
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Mark {
    Role(NodeRole),
    Icon(Icon, Color32),
}

struct FilterItem {
    pill: FilterPill,
    text: String,
    spoken: String,
    mark: Option<Mark>,
    width: f32,
}

impl FilterItem {
    fn mark_width(&self) -> f32 {
        match self.mark {
            None => 0.0,
            Some(Mark::Role(_)) => BADGE + BADGE_GAP,
            Some(Mark::Icon(..)) => ICON + BADGE_GAP,
        }
    }
}

fn role_of(pill: FilterPill) -> Option<NodeRole> {
    Some(match pill {
        FilterPill::Reader => NodeRole::Reader,
        FilterPill::Planner => NodeRole::Planner,
        FilterPill::Implementor => NodeRole::Implementor,
        FilterPill::Auditor => NodeRole::Auditor,
        FilterPill::TestWriter => NodeRole::TestWriter,
        FilterPill::Merger => NodeRole::Merger,
        FilterPill::Debloater => NodeRole::Debloater,
        FilterPill::All | FilterPill::Panel | FilterPill::Failed => return None,
    })
}

fn filter_items(
    painter: &Painter,
    trees: &[Tree],
    chosen: FilterPill,
    look: &Look,
) -> Vec<FilterItem> {
    choices(trees, chosen)
        .into_iter()
        .map(|(pill, count)| {
            let text = format!("{} {count}", pill.label());
            let card = if count == 1 { "card" } else { "cards" };
            let spoken = format!("{}, {count} {card}", pill.label());
            let mark = match pill {
                FilterPill::All => None,
                FilterPill::Panel => Some(Mark::Icon(icon::USERS, look.fg2)),
                FilterPill::Failed => Some(Mark::Icon(icon::FAILED, look.failed)),
                _ => role_of(pill).map(Mark::Role),
            };
            let strong = layout(
                painter,
                &text,
                STRONG,
                Color32::PLACEHOLDER,
                f32::INFINITY,
                1,
            );
            let mut item = FilterItem {
                pill,
                text,
                spoken,
                mark,
                width: 0.0,
            };
            item.width = (2.0 * FILTER_SIDE + item.mark_width() + strong.size().x).ceil();
            item
        })
        .collect()
}

fn filters_width(items: &[FilterItem]) -> f32 {
    items.iter().map(|item| item.width).sum::<f32>()
        + FILTER_GAP * items.len().saturating_sub(1) as f32
}

/// The filter bar.
pub struct FilterBar<'a> {
    pub trees: &'a [Tree],
    pub query: &'a mut String,
    pub chosen: FilterPill,
    /// Put the keyboard into the search field in this frame.
    pub focus_search: bool,
    pub window_width: f32,
}

impl FilterBar<'_> {
    /// Also returns the cards that fit.
    pub fn show(self, ui: &mut Ui, look: &Look) -> (Option<Action>, FilterResult) {
        let bar = ui.max_rect();
        let width = bar.width().max(0.0);
        paint_edge(ui, look, bar, true);
        let pad = side_of(width);
        let search_w = if width < SEARCH_NARROW_BAR {
            (width / 3.0).max(SEARCH_MIN).ceil()
        } else {
            SEARCH_WIDTH
        };

        let mut action = None;
        let mut bar_ui = ui.new_child(
            UiBuilder::new()
                .id_salt("filter_bar")
                .max_rect(bar)
                .layout(Layout::left_to_right(Align::Center)),
        );
        bar_ui.spacing_mut().item_spacing = Vec2::ZERO;
        bar_ui.shrink_clip_rect(bar);
        bar_ui.add_space(pad);

        let field_response = Field::search("Find a card", &mut *self.query)
            .hint("Find a card (/)")
            .width(search_w)
            .show(&mut bar_ui, look);
        if self.focus_search {
            field_response.request_focus();
        }
        if field_response.lost_focus() && bar_ui.input(|input| input.key_pressed(Key::Enter)) {
            action = Some(Action::OpenFirstMatch);
        }

        bar_ui.add_space(SEARCH_TO_FILTERS);
        let filters_x = bar_ui.cursor().min.x;
        let items = filter_items(bar_ui.painter(), self.trees, self.chosen, look);
        let filters_w = filters_width(&items);
        let chosen_index = items
            .iter()
            .position(|item| item.pill == self.chosen)
            .unwrap_or(0);

        let right = (bar.right() - pad).floor();
        let after_search = (right - filters_x).max(0.0);
        let found = evaluate(self.trees, self.query.as_str(), self.chosen);
        let counter = found.active.then(|| {
            let cards = if found.total == 1 { "card" } else { "cards" };
            format!("{} of {} {cards}", found.ids.len(), found.total)
        });
        let counter_w = counter.as_deref().map_or(0.0, |text| {
            layout(bar_ui.painter(), text, SMALL, look.fg3, f32::INFINITY, 1)
                .size()
                .x
        });
        let reserve = if found.active {
            counter_w + COUNTER_GAP
        } else {
            0.0
        };
        let room = after_search - reserve;
        let is_list = self.window_width < LIST_FROM_WINDOW || filters_w > room;
        let controls_w = if is_list {
            room.clamp(LIST_MIN, LIST_MAX)
        } else {
            filters_w
        };
        let show_counter = room >= controls_w;

        let picked = if is_list {
            let labels: Vec<&str> = items.iter().map(|item| item.text.as_str()).collect();
            list(
                &mut bar_ui,
                look,
                "Which cards to show",
                &labels,
                chosen_index,
                controls_w,
            )
            .map(|index| Action::Filter(items[index].pill))
        } else {
            show_filters(&mut bar_ui, look, &items, chosen_index)
        };
        if let Some(picked) = picked {
            action = Some(picked);
        }

        if show_counter && let Some(counter) = counter.as_deref() {
            let galley = layout(bar_ui.painter(), counter, SMALL, look.fg3, f32::INFINITY, 1);
            let at = pos2(
                (right - galley.size().x).floor(),
                (bar.center().y - galley.size().y / 2.0).round(),
            );
            let place = Rect::from_min_size(at, galley.size());
            bar_ui
                .interact(place, bar_ui.scope_id().with("counter"), Sense::hover())
                .widget_info(|| WidgetInfo::labeled(Role::Label, true, counter));
            paint_text(bar_ui.painter(), at, galley);
        }
        (action, found)
    }
}

/// The filters as one group of radio buttons with one stop for the Tab key.
fn show_filters(
    ui: &mut Ui,
    look: &Look,
    items: &[FilterItem],
    chosen_index: usize,
) -> Option<Action> {
    let (_, rect) = ui.allocate_space(vec2(filters_width(items), HEIGHT));
    let id = ui.make_persistent_id(("filter_group", "Which cards to show"));
    let whole = ui.interact(rect, id, Sense::focusable_noninteractive());
    let now = items.get(chosen_index).map_or("", |item| item.pill.label());
    whole.widget_info(|| choice_info(ui, Role::RadioGroup, "Which cards to show", now));
    let mut picked = arrow_step(ui, &whole).map(|step| {
        let count = items.len().max(1) as isize;
        (chosen_index as isize + step).rem_euclid(count) as usize
    });
    focus_ring(ui, look, &whole);

    let mut left = rect.left();
    for (index, item) in items.iter().enumerate() {
        let place = Rect::from_min_size(pos2(left, rect.top()), vec2(item.width, HEIGHT));
        left += item.width + FILTER_GAP;
        let is_chosen = index == chosen_index;
        let response = ui
            .interact(place, id.with(index), Sense::CLICK)
            .on_hover_cursor(CursorIcon::PointingHand);
        response.widget_info(|| {
            WidgetInfo::selected(
                Role::RadioButton,
                ui.is_enabled(),
                is_chosen,
                item.spoken.as_str(),
            )
        });
        if response.clicked() {
            picked = Some(index);
        }
        if is_chosen {
            ui.painter().rect_filled(place, RADIUS, look.raised);
        }
        let (plain, lit) = match item.pill {
            FilterPill::Failed => (look.failed, look.failed),
            _ if is_chosen => (look.fg, look.fg),
            _ => (look.fg2, look.fg),
        };
        let color = motion::hover(&response, plain, lit);
        paint_filter(ui.painter(), look, place, item, is_chosen, color);
    }
    picked
        .filter(|&index| index != chosen_index && index < items.len())
        .map(|index| Action::Filter(items[index].pill))
}

fn paint_filter(
    painter: &Painter,
    look: &Look,
    place: Rect,
    item: &FilterItem,
    is_chosen: bool,
    color: Color32,
) {
    let marker_left = (place.left() + FILTER_SIDE).round();
    if let Some(mark) = item.mark {
        match mark {
            Mark::Role(role) => {
                let rect = Rect::from_min_size(
                    pos2(marker_left, (place.center().y - BADGE / 2.0).round()),
                    Vec2::splat(BADGE),
                );
                role_badge(painter, rect, Corners::All(4.0), look, role);
            }
            Mark::Icon(glyph, color) => {
                let center = pos2(marker_left + ICON / 2.0, place.center().y).round();
                glyph.paint(painter, center, ICON, color);
            }
        }
    }
    let kind = if is_chosen { STRONG } else { MEDIUM };
    let word = layout(
        painter,
        &item.text,
        kind,
        Color32::PLACEHOLDER,
        f32::INFINITY,
        1,
    );
    let at = pos2(
        (place.left() + FILTER_SIDE + item.mark_width()).round(),
        (place.center().y - word.size().y / 2.0).round(),
    );
    painter.galley(at, word, color);
}
