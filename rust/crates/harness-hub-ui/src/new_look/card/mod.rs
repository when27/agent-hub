//! One card of the canvas: who works on what, how it goes, and which program runs it.

use super::badge::{
    CREW_HEIGHT, Corners, crew_strip, model_line, role_badge, spoken, state_tag, step_marks,
};
use super::paint_text;
use super::theme::{CARD_TITLE, LEAD_TITLE, Look, MONO, SMALL, STRONG, TEXT, layout};
use crate::state::{Node, NodeRole, NodeStatus};
use eframe::egui::{
    Color32, CornerRadius, CursorIcon, Galley, Painter, Pos2, Rect, Role, Sense, Stroke,
    StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};
use std::sync::Arc;

const WIDTH_ARCHITECT: f32 = 300.0;
const WIDTH_HELPER: f32 = 264.0;
const CORNER_RADIUS: u8 = 8;
const BADGE_SIZE: f32 = 46.0;
const BADGE_RADIUS: f32 = 7.0;
const PAD_X: f32 = 12.0;
const HEAD_TEXT_X: f32 = 56.0;
const ROLE_Y: f32 = 6.0;
const META_Y: f32 = 23.0;
const STATE_RIGHT: f32 = 11.0;
const TITLE_Y: f32 = 55.0;
const CREW_GAP: f32 = 9.0;
const CREW_MOST: usize = 8;
const CREW_TOP_GAP: f32 = 9.0;
const DOING_GAP: f32 = 3.0;
const STEP_GAP: f32 = 8.0;
const STEP_ROW_HEIGHT: f32 = 16.0;
const BELOW_STEPS: f32 = 10.0;
const STEP_MARKS_GAP: f32 = 6.0;
const PROGRAM_LINE_HEIGHT: f32 = 1.0;
const PROGRAM_ROW_HEIGHT: f32 = 26.0;
const PROGRAM_GAP: f32 = 6.0;
const SHADOW_OFFSET: f32 = 3.0;
const SELECT_OUTLINE_OFFSET: f32 = 1.0;
const SELECT_OUTLINE_WIDTH: f32 = 3.0;
const SELECT_OUTLINE_RADIUS: u8 = 9;
const FOCUS_OUTLINE_OFFSET: f32 = 3.0;
const FOCUS_OUTLINE_WIDTH: f32 = 1.5;
const FOCUS_OUTLINE_RADIUS: u8 = 11;

pub struct Card<'a> {
    pub node: &'a Node,
    /// The helpers of an architect, else empty.
    pub crew: &'a [&'a Node],
    /// The id of the card that is selected anywhere in the window.
    pub selected: Option<&'a str>,
}

/// The laid-out texts and row positions that both [`size`] and [`show`] use.
struct Parts {
    width: f32,
    height: f32,
    title: Arc<Galley>,
    crew_y: Option<f32>,
    doing: Option<TextRow>,
    steps_y: f32,
    steps_label: Arc<Galley>,
    time: Arc<Galley>,
    program: Option<ProgramParts>,
}

struct TextRow {
    galley: Arc<Galley>,
    y: f32,
}

struct ProgramParts {
    name: Arc<Galley>,
    pid: Option<Arc<Galley>>,
    line_y: f32,
    row_y: f32,
}

impl Parts {
    fn new(painter: &Painter, look: &Look, card: &Card<'_>, time: &str) -> Self {
        let node = card.node;
        let status = node.status;
        let is_architect = node.role == NodeRole::Architect;
        let width = if is_architect {
            WIDTH_ARCHITECT
        } else {
            WIDTH_HELPER
        };

        let title_kind = if is_architect { LEAD_TITLE } else { CARD_TITLE };
        let title_rows = if is_architect { 3 } else { 2 };
        let title_color = match status {
            NodeStatus::Idle | NodeStatus::Closed => look.fg2,
            _ => look.fg,
        };
        let title = layout(
            painter,
            &node.title,
            title_kind,
            title_color,
            width - 2.0 * PAD_X,
            title_rows,
        );
        let mut y = TITLE_Y + title.size().y;

        let crew_y = if card.crew.is_empty() {
            None
        } else {
            y += CREW_TOP_GAP;
            let top = y;
            y += CREW_HEIGHT;
            Some(top)
        };

        // Without a step, the state gives its own word as the step. The head of the card says that already.
        let doing = if node.doing.trim().is_empty() || node.doing == node.status_text {
            None
        } else {
            y += DOING_GAP;
            let top = y;
            let color = match status {
                NodeStatus::Failed | NodeStatus::Timeout => look.failed,
                _ => look.fg2,
            };
            let galley = layout(painter, &node.doing, TEXT, color, width - 2.0 * PAD_X, 1);
            y += galley.size().y;
            Some(TextRow { galley, y: top })
        };

        let steps_y = y + STEP_GAP;
        y = steps_y + STEP_ROW_HEIGHT + BELOW_STEPS;

        let steps_label = layout(
            painter,
            &node.steps_label,
            SMALL,
            look.fg3,
            f32::INFINITY,
            1,
        );
        let time = layout(painter, time, MONO, look.fg3, f32::INFINITY, 1);

        let program = program_texts(painter, look, node, width).map(|(name, pid)| {
            let line_y = y;
            let row_y = line_y + PROGRAM_LINE_HEIGHT;
            y = row_y + PROGRAM_ROW_HEIGHT;
            ProgramParts {
                name,
                pid,
                line_y,
                row_y,
            }
        });

        Self {
            width,
            height: y,
            title,
            crew_y,
            doing,
            steps_y,
            steps_label,
            time,
            program,
        }
    }
}

/// How much room the card needs.
pub fn size(painter: &Painter, card: &Card<'_>) -> Vec2 {
    let look = Look::of(painter.ctx().theme());
    let parts = Parts::new(painter, look, card, "");
    vec2(parts.width, parts.height)
}

/// Paints the card with its top left corner at `at`. Returns the id of the card or crew badge that was clicked.
pub fn show(ui: &mut Ui, look: &Look, at: Pos2, card: &Card<'_>, now_ms: f64) -> Option<String> {
    let node = card.node;
    let time = crate::state::format_elapsed(node.started_at, node.ended_at, now_ms);
    let parts = Parts::new(ui.painter(), look, card, &time);
    let rect = Rect::from_min_size(at, vec2(parts.width, parts.height));
    let is_selected = card.selected == Some(node.id.as_str());
    let id = ui.scope_id().with(("card", node.id.as_str()));
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, is_selected, spoken(node)));

    let fill = if is_selected || response.hovered() {
        look.raised
    } else {
        look.card
    };
    {
        let painter = ui.painter();
        paint_shell(painter, look, rect, node, fill);
        paint_head(painter, look, rect, node);
        paint_body(painter, look, rect, node, &parts);
    }

    let crew_clicked = if let Some(y) = parts.crew_y {
        crew_strip(
            ui,
            look,
            pos2(rect.left() + PAD_X, rect.top() + y),
            CREW_GAP,
            card.crew,
            CREW_MOST,
            card.selected,
            fill,
            "card",
        )
    } else {
        None
    };

    paint_outline(ui.painter(), look, rect, is_selected, response.has_focus());

    if let Some(id) = crew_clicked {
        return Some(id);
    }
    response.clicked().then(|| node.id.clone())
}

fn paint_shell(painter: &Painter, look: &Look, rect: Rect, node: &Node, fill: Color32) {
    if !matches!(
        node.status,
        NodeStatus::Done | NodeStatus::Idle | NodeStatus::Closed
    ) {
        painter.rect_filled(
            rect.translate(vec2(0.0, SHADOW_OFFSET)),
            CornerRadius::same(CORNER_RADIUS),
            look.shadow,
        );
    }
    painter.rect_filled(rect, CornerRadius::same(CORNER_RADIUS), fill);
    let border = match node.status {
        NodeStatus::Failed | NodeStatus::Timeout => look.failed,
        _ => look.line,
    };
    painter.rect_stroke(
        rect,
        CornerRadius::same(CORNER_RADIUS),
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    role_badge(
        painter,
        Rect::from_min_size(rect.left_top(), vec2(BADGE_SIZE, BADGE_SIZE)),
        Corners::TopLeft(BADGE_RADIUS),
        look,
        node.role,
    );
}

fn paint_head(painter: &Painter, look: &Look, rect: Rect, node: &Node) {
    let text = rect.left_top() + vec2(HEAD_TEXT_X, ROLE_Y);
    let state_left = state_tag(
        painter,
        pos2(rect.right() - STATE_RIGHT, text.y),
        look,
        node,
    );
    let role = layout(
        painter,
        node.role.label(),
        STRONG,
        look.fg,
        state_left - text.x,
        1,
    );
    paint_text(painter, text, role);
    let width = rect.right() - PAD_X - text.x;
    let model = layout(painter, &model_line(node), SMALL, look.fg3, width, 1);
    paint_text(painter, pos2(text.x, rect.top() + META_Y), model);
}

fn paint_body(painter: &Painter, look: &Look, rect: Rect, node: &Node, parts: &Parts) {
    paint_text(
        painter,
        pos2(rect.left() + PAD_X, rect.top() + TITLE_Y),
        parts.title.clone(),
    );
    if let Some(doing) = &parts.doing {
        paint_text(
            painter,
            pos2(rect.left() + PAD_X, rect.top() + doing.y),
            doing.galley.clone(),
        );
    }
    paint_steps(painter, look, rect, node, parts);
    paint_program(painter, look, rect, parts);
}

fn paint_steps(painter: &Painter, look: &Look, rect: Rect, node: &Node, parts: &Parts) {
    let top = rect.top() + parts.steps_y;
    let marks_end = step_marks(
        painter,
        pos2(rect.left() + PAD_X, top + STEP_ROW_HEIGHT / 2.0),
        look,
        // The cast turns negative numbers and NaN into 0.
        node.steps as usize,
        node.running,
    );
    paint_text(
        painter,
        pos2(marks_end + STEP_MARKS_GAP, top),
        parts.steps_label.clone(),
    );
    let time_x = (rect.right() - PAD_X - parts.time.size().x).round();
    paint_text(painter, pos2(time_x, top), parts.time.clone());
}

fn paint_program(painter: &Painter, look: &Look, rect: Rect, parts: &Parts) {
    let Some(program) = &parts.program else {
        return;
    };
    let line = Rect::from_min_size(
        pos2(rect.left(), rect.top() + program.line_y),
        vec2(parts.width, PROGRAM_LINE_HEIGHT),
    );
    painter.rect_filled(line, CornerRadius::ZERO, look.line);
    let name_y = centered_text_y(rect.top() + program.row_y, &program.name);
    paint_text(
        painter,
        pos2(rect.left() + PAD_X, name_y),
        program.name.clone(),
    );
    if let Some(pid) = &program.pid {
        let pid_x = (rect.right() - PAD_X - pid.size().x).round();
        let pid_y = centered_text_y(rect.top() + program.row_y, pid);
        paint_text(painter, pos2(pid_x, pid_y), pid.clone());
    }
}

fn paint_outline(painter: &Painter, look: &Look, rect: Rect, is_selected: bool, has_focus: bool) {
    if is_selected {
        painter.rect_stroke(
            rect.expand(SELECT_OUTLINE_OFFSET),
            CornerRadius::same(SELECT_OUTLINE_RADIUS),
            Stroke::new(SELECT_OUTLINE_WIDTH, look.accent_line),
            StrokeKind::Outside,
        );
    } else if has_focus {
        painter.rect_stroke(
            rect.expand(FOCUS_OUTLINE_OFFSET),
            CornerRadius::same(FOCUS_OUTLINE_RADIUS),
            Stroke::new(FOCUS_OUTLINE_WIDTH, look.accent_line),
            StrokeKind::Outside,
        );
    }
}

fn centered_text_y(row_top: f32, text: &Galley) -> f32 {
    (row_top + (PROGRAM_ROW_HEIGHT - text.size().y) / 2.0).round()
}

/// The program's name and process id.
fn program_texts(
    painter: &Painter,
    look: &Look,
    node: &Node,
    width: f32,
) -> Option<(Arc<Galley>, Option<Arc<Galley>>)> {
    let runs = node.runs_in.as_ref()?;
    if runs.text.trim().is_empty() {
        return None;
    }
    let name_text = match runs.pid {
        Some(pid) => runs
            .text
            .strip_suffix(&format!(" · {pid}"))
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(runs.text.as_str()),
        None => runs.text.as_str(),
    };
    let pid = runs
        .pid
        .map(|pid| layout(painter, &pid.to_string(), MONO, look.fg3, f32::INFINITY, 1));
    let pid_width = pid.as_ref().map_or(0.0, |galley| galley.size().x);
    let gap = if pid.is_some() { PROGRAM_GAP } else { 0.0 };
    let name_width = (width - 2.0 * PAD_X - pid_width - gap).max(1.0);
    let name = layout(painter, name_text, SMALL, look.fg3, name_width, 1);
    Some((name, pid))
}
