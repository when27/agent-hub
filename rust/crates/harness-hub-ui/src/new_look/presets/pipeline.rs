//! How far a run of High is: its steps, its reviews and the folders that its workers have locked.

use super::super::badge::{plate, status_symbol};
use super::super::controls::list;
use super::super::theme::{HEADING, Look, MONO, SMALL, STRONG, TEXT, layout};
use super::super::{badge::joined, paint_text};
use super::cards::{BADGE, BADGE_CORNERS};
use super::model::{PipelineStep, StepState, pipeline_steps, review_state, run_note};
use super::page::{HEAD_GAP, show_head, show_lead, show_text_as, speak};
use super::{Facts, Room, refresh_button};
use crate::shell::presets::{FolderLock, PipelineRunRef, collect_pipeline_runs, normalize_locks};
use crate::state::NodeStatus;
use eframe::egui::{Color32, Rect, Role, Ui, UiBuilder, pos2, vec2};
use serde_json::Value;
use std::time::Duration;

const NAME_LEFT: f32 = BADGE + 14.0;
const LINE_WIDTH: f32 = 2.0;
const STEP_GAP: f32 = 18.0;
const PART_GAP: f32 = 28.0;
const NAME_WIDTH: f32 = 128.0;
const COLUMN_GAP: f32 = 14.0;
const ROW_PAD: f32 = 7.0;

/// `chosen` is the run in view. Returns whether to look for the latest runs.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    facts: &Facts<'_>,
    room: Room,
    chosen: &mut Option<String>,
) -> bool {
    let runs = collect_pipeline_runs(facts.pipeline);
    let is_chosen = |run: &PipelineRunRef<'_>| Some(&run.key) == chosen.as_ref();
    let now = runs.iter().position(is_chosen).unwrap_or(0);
    let names: Vec<String> = runs
        .iter()
        .map(|run| {
            let folder = run.run.get("folder").and_then(Value::as_str);
            joined(&[&run.id, folder.unwrap_or_default()])
        })
        .collect();

    let button = refresh_button("Refresh");
    let button_width = button.size(ui).x;
    let names_width = if names.len() < 2 {
        0.0
    } else {
        let widths = names.iter().map(|name| {
            let word = layout(ui.painter(), name, TEXT, look.fg, f32::INFINITY, 1);
            word.size().x + 41.0 // its edges and arrow
        });
        let room = ui.available_width() - button_width - HEAD_GAP;
        let width = widths.fold(0.0, f32::max).ceil();
        width.clamp(120.0, 260.0).min(room.max(60.0))
    };
    let mut controls_width = button_width;
    if names_width > 0.0 {
        controls_width += names_width + HEAD_GAP;
    }
    let is_refresh = show_head(ui, look, "Pipeline", controls_width, |ui| {
        if names_width > 0.0 {
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            if let Some(picked) = list(ui, look, "Which run to show", &names, now, names_width) {
                *chosen = Some(runs[picked].key.clone());
            }
        }
        let refresh = button.show(ui, look);
        refresh.on_hover_text("Look for the latest runs").clicked()
    });

    let Some(run) = runs.get(now) else {
        let text = "No run yet. High works in steps, and you can follow them here.";
        show_lead(ui, look, text);
        return is_refresh;
    };
    let note = run_note(run.run);
    let name = if names.len() < 2 { &names[now] } else { "" }; // the list has it
    let line = joined(&[name, &note]);
    if !line.is_empty() {
        show_lead(ui, look, &line);
    }
    ui.add_space(18.0);
    show_steps(ui, look, &pipeline_steps(run.run), room);
    show_parts(ui, look, facts, run.run, room);
    is_refresh
}

fn node_status(state: StepState) -> NodeStatus {
    match state {
        StepState::Done => NodeStatus::Done,
        StepState::Working => NodeStatus::Working,
        StepState::Failed => NodeStatus::Failed,
        StepState::Waiting => NodeStatus::Idle,
    }
}

fn show_steps(ui: &mut Ui, look: &Look, steps: &[PipelineStep], room: Room) {
    let is_stacked = room <= Room::Narrow;
    let count = steps.len() as f32;
    let width = ui.available_width();
    let height = if is_stacked {
        count * BADGE + (count - 1.0) * STEP_GAP
    } else {
        BADGE + 10.0 + STRONG.line + SMALL.line
    };
    let (_, place) = ui.allocate_space(vec2(width, height));
    for (index, step) in steps.iter().enumerate() {
        let at = if is_stacked {
            place.min + vec2(0.0, index as f32 * (BADGE + STEP_GAP))
        } else {
            place.min + vec2(index as f32 * width / count, 0.0)
        };
        let badge = Rect::from_min_size(at.round(), vec2(BADGE, BADGE));
        let color = look.status(node_status(step.state));
        let name = layout(ui.painter(), step.name, STRONG, look.fg, f32::INFINITY, 1);
        let word = layout(
            ui.painter(),
            step.state.word(),
            SMALL,
            color,
            f32::INFINITY,
            1,
        );
        let (name_at, word_at, next) = if is_stacked {
            let middle = badge.center().y;
            let word_left = place.right() - word.size().x;
            (
                pos2(at.x + NAME_LEFT, middle - name.size().y / 2.0),
                pos2(word_left, middle - word.size().y / 2.0),
                Rect::from_min_size(
                    badge.left_bottom() + vec2(14.0, 4.0),
                    vec2(LINE_WIDTH, STEP_GAP - 8.0),
                ),
            )
        } else {
            let name_at = badge.left_bottom() + vec2(0.0, 10.0);
            (
                name_at,
                name_at + vec2(0.0, STRONG.line),
                Rect::from_min_size(
                    badge.min + vec2(42.0, 14.0),
                    vec2(width / count - 50.0, LINE_WIDTH),
                ),
            )
        };
        let spoken = format!("{}: {}", step.name, step.state.word());
        let words = Rect::from_min_size(name_at, name.size()).union(badge);
        speak(ui, words, &spoken);

        if index + 1 < steps.len() {
            let is_done = step.state == StepState::Done;
            let color = if is_done { look.done } else { look.strong };
            ui.painter().rect_filled(next, 0, color);
        }
        let mut painter = ui.painter().clone();
        if step.state == StepState::Waiting {
            painter.multiply_opacity(0.45);
        }
        let (fill, symbol) = look.badge(step.badge.node_role());
        plate(
            &painter,
            badge,
            BADGE_CORNERS,
            fill,
            step.badge.icon(),
            symbol,
        );
        if step.state != StepState::Waiting {
            let mark = badge.right_bottom() - vec2(3.0, 3.0);
            painter.circle_filled(mark, 7.0, look.frame);
            status_symbol(&painter, mark, 12.0, look, node_status(step.state));
        }
        paint_text(ui.painter(), name_at.round(), name);
        paint_text(ui.painter(), word_at.round(), word);
    }
}

/// The reviews and the locked folders, beside each other when there is room.
fn show_parts(ui: &mut Ui, look: &Look, facts: &Facts<'_>, run: &Value, room: Room) {
    let place = ui.available_rect_before_wrap();
    let width = if room == Room::Wide {
        ((place.width() - PART_GAP) / 2.0).floor()
    } else {
        place.width()
    };
    let part = |ui: &mut Ui, salt: &str, left: f32, top: f32| {
        let place = Rect::from_min_size(pos2(left, top), vec2(width, f32::INFINITY));
        ui.new_child(UiBuilder::new().id_salt(salt).max_rect(place))
    };
    let mut reviews = part(ui, "reviews", place.left(), place.top());
    show_reviews(&mut reviews, look, facts, run, room);
    let below = reviews.min_rect().bottom();
    let mut locks = if room == Room::Wide {
        part(ui, "locks", place.left() + width + PART_GAP, place.top())
    } else {
        part(ui, "locks", place.left(), below)
    };
    show_locks(&mut locks, look, facts, run, room);
    let bottom = below.max(locks.min_rect().bottom());
    ui.allocate_space(vec2(place.width(), bottom - place.top()));
}

fn show_part_title(ui: &mut Ui, look: &Look, title: &str) {
    ui.add_space(24.0);
    show_text_as(ui, title, HEADING, look.fg, Role::Heading);
}

fn show_reviews(ui: &mut Ui, look: &Look, facts: &Facts<'_>, run: &Value, room: Room) {
    let reviews = review_state(run, facts.settings);
    show_part_title(ui, look, "Reviews");
    show_lead(ui, look, &reviews.summary);
    ui.add_space(8.0);
    for (index, reviewer) in reviews.reviewers.iter().enumerate() {
        // Two reviewers may have the same model.
        ui.push_id(index, |ui| {
            show_entry(ui, look, room, &reviewer.name, &reviewer.text, None);
        });
    }
    if !reviews.verdict.is_empty() {
        show_entry(ui, look, room, "Final Judge", &reviews.verdict, None);
    }
}

fn show_locks(ui: &mut Ui, look: &Look, facts: &Facts<'_>, run: &Value, room: Room) {
    show_part_title(ui, look, "Locked folders");
    let locks = normalize_locks(run.get("locks"), facts.now_ms);
    if locks.is_empty() {
        show_lead(ui, look, "No folder is locked.");
        return;
    }
    let lead = "Only the worker with the lock may change what's in them.";
    show_lead(ui, look, lead);
    ui.add_space(8.0);
    for (index, FolderLock { worker, paths, ttl }) in locks.iter().enumerate() {
        let paths = match paths.join(", ") {
            none if none.is_empty() => "Unknown folder".to_owned(),
            paths => paths,
        };
        let color = if ttl.expired { look.warn } else { look.fg2 };
        ui.push_id(index, |ui| {
            show_entry(ui, look, room, worker, &paths, Some((&ttl.text, color)));
        });
    }
    if locks.iter().any(|lock| !lock.ttl.expired) {
        ui.ctx().request_repaint_after(Duration::from_secs(1)); // their time counts down
    }
}

/// A line with a name, what there is to say about it, and at its end a time.
fn show_entry(
    ui: &mut Ui,
    look: &Look,
    room: Room,
    name: &str,
    text: &str,
    end: Option<(&str, Color32)>,
) {
    let width = ui.available_width();
    let painter = ui.painter().clone();
    let end_word = end.map(|(text, color)| layout(&painter, text, MONO, color, f32::INFINITY, 1));
    let end_width = end_word
        .as_ref()
        .map_or(0.0, |word| word.size().x + COLUMN_GAP);
    let is_below = room == Room::Tiny;
    let (name_width, text_at, text_width) = if is_below {
        (width - end_width, vec2(0.0, STRONG.line + 2.0), width)
    } else {
        let left = NAME_WIDTH + COLUMN_GAP;
        (NAME_WIDTH, vec2(left, 0.0), width - left - end_width)
    };
    let name_word = layout(&painter, name, STRONG, look.fg, name_width, usize::MAX);
    let words = layout(&painter, text, TEXT, look.fg2, text_width, usize::MAX);
    let height = name_word.size().y.max(text_at.y + words.size().y);
    let (_, place) = ui.allocate_space(vec2(width, 1.0 + 2.0 * ROW_PAD + height));
    let line = Rect::from_min_size(place.min.round(), vec2(width, 1.0));
    painter.rect_filled(line, 0, look.line);
    let ending = end.map_or("", |(text, _)| text);
    speak(ui, place, &format!("{name}: {}", joined(&[text, ending])));
    let at = place.min + vec2(0.0, 1.0 + ROW_PAD);
    paint_text(&painter, at.round(), name_word);
    paint_text(&painter, (at + text_at).round(), words);
    if let Some(word) = end_word {
        let at = pos2(place.right() - word.size().x, at.y + 1.0);
        paint_text(&painter, at.round(), word);
    }
}
