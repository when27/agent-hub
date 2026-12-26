//! The sidebar: the mark, the pages, the chats with their crews, and the other AI programs.

use super::badge::{self, CREW_HEIGHT, Corners};
use super::theme::{BRAND, HEADING, Icon, Look, MENU, MONO, SMALL, STRONG, layout};
use super::{Team, icon, paint_text};
use crate::state::{NodeStatus, OtherProgram};
use eframe::egui::{
    self, Align, CornerRadius, CursorIcon, Galley, Layout, Painter, Rect, Role, Sense, Stroke,
    StrokeKind, Ui, UiBuilder, WidgetInfo, pos2, vec2,
};
use std::sync::Arc;

const MARK_HEIGHT: f32 = 52.0;
const PAGE_ROW_HEIGHT: f32 = 34.0;
const ICON_SIZE: f32 = 18.0;
const PAGES_GAP: f32 = 18.0;
const HEADING_GAP: f32 = 8.0;
const BOX_GAP: f32 = 6.0;
const BOX_PADDING_X: f32 = 10.0;
const BOX_PADDING_Y: f32 = 8.0;
const CREW_GAP: f32 = 6.0;
const PROGRAM_ROW_HEIGHT: f32 = 30.0;
const FOOTER_BOTTOM_GAP: f32 = 10.0;
/// The chats keep at least this much room, about two of them; the lower part gives way before.
const LIST_MIN_HEIGHT: f32 = 200.0;
/// The selected outline reaches three points outside a box; the scroll clip leaves room for it.
const LIST_CLIP_INSET: f32 = 4.0;

/// Each page with its icon, and the filled one it has while it is open.
const PAGES: [(&str, Icon, Icon); 6] = [
    ("Canvas", icon::TREE, icon::MARK),
    ("Presets & Pipeline", icon::USERS, icon::USERS_OPEN),
    ("Terminal", icon::TERMINAL, icon::TERMINAL_OPEN),
    ("Changelog", icon::SCROLL, icon::SCROLL_OPEN),
    ("Settings", icon::GEAR, icon::GEAR_OPEN),
    ("Manage Agent Hub", icon::WRENCH, icon::WRENCH_OPEN),
];

struct BoxLayout {
    title: Arc<Galley>,
    line: Arc<Galley>,
    line_text: String,
    height: f32,
}

/// Returns the id of the card that a click on a chat or crew badge selects.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    teams: &[Team<'_>],
    programs: &[OtherProgram],
    selected: Option<&str>,
) -> Option<String> {
    let area = ui.max_rect();
    paint_edge(ui, area, look);
    paint_mark(ui, look, area);
    paint_pages(ui, look, area);

    let pages_bottom = area.top() + MARK_HEIGHT + PAGES.len() as f32 * PAGE_ROW_HEIGHT;
    let chats_heading_top = pages_bottom + PAGES_GAP;
    let chats_top = chats_heading_top + HEADING.line + HEADING_GAP;
    paint_heading(ui, look, area, "Chats", teams.len(), chats_heading_top);

    let lower_top = paint_bottom(ui, look, area, programs, chats_top + LIST_MIN_HEIGHT);
    let list_bottom = (lower_top - HEADING_GAP).max(chats_top);
    let list = Rect::from_min_max(
        pos2(area.left(), chats_top),
        pos2(area.right(), list_bottom),
    );
    show_chats(ui, look, teams, area, list, selected)
}

fn paint_edge(ui: &Ui, area: Rect, look: &Look) {
    let edge = Rect::from_min_max(
        pos2(area.right() - 1.0, area.top()),
        pos2(area.right(), area.bottom()),
    );
    ui.painter()
        .rect_filled(edge, CornerRadius::ZERO, look.line);
}

fn paint_mark(ui: &Ui, look: &Look, area: Rect) {
    let painter = ui.painter();
    let mark_rect = Rect::from_min_size(
        pos2(area.left() + 12.0, area.top() + (MARK_HEIGHT - 30.0) / 2.0),
        vec2(30.0, 30.0),
    );
    badge::plate(
        painter,
        mark_rect,
        Corners::All(5.0),
        look.accent,
        icon::MARK,
        look.on_accent,
    );
    let brand = layout(painter, "Harness Hub", BRAND, look.fg, f32::INFINITY, 1);
    let y = (area.top() + (MARK_HEIGHT - brand.size().y) / 2.0).round();
    paint_text(painter, pos2(area.left() + 52.0, y), brand);
}

fn paint_pages(ui: &Ui, look: &Look, area: Rect) {
    let painter = ui.painter();
    let row_left = area.left() + 10.0;
    let row_width = (area.width() - 20.0).max(0.0);
    for (index, page) in PAGES.iter().enumerate() {
        let (name, idle_symbol, open_symbol) = *page;
        let top = area.top() + MARK_HEIGHT + index as f32 * PAGE_ROW_HEIGHT;
        let row = Rect::from_min_size(pos2(row_left, top), vec2(row_width, PAGE_ROW_HEIGHT));
        let is_current = index == 0;
        if is_current {
            painter.rect_filled(row, CornerRadius::same(6), look.raised);
            let bar = Rect::from_min_max(
                pos2(area.left(), row.top() + 5.0),
                pos2(area.left() + 4.0, row.bottom() - 5.0),
            );
            painter.rect_filled(
                bar,
                CornerRadius {
                    nw: 0,
                    ne: 3,
                    sw: 0,
                    se: 3,
                },
                look.accent_line,
            );
        }
        let (symbol, text_color, icon_color) = if is_current {
            (open_symbol, look.fg, look.accent_line)
        } else {
            (idle_symbol, look.fg2, look.fg2)
        };
        let center_y = row.center().y.round();
        let center = pos2(row.left() + 10.0 + ICON_SIZE / 2.0, center_y);
        symbol.paint(painter, center, ICON_SIZE, icon_color);
        let name_left = row.left() + 38.0;
        let name_width = (row.right() - name_left).max(1.0);
        let name = layout(painter, name, MENU, text_color, name_width, 1);
        let name_y = (row.center().y - name.size().y / 2.0).round();
        paint_text(painter, pos2(name_left, name_y), name);
    }
}

fn paint_heading(ui: &Ui, look: &Look, area: Rect, title: &str, count: usize, top: f32) {
    let painter = ui.painter();
    let y = top.round();
    let heading = layout(painter, title, HEADING, look.fg2, f32::INFINITY, 1);
    paint_text(painter, pos2(area.left() + 12.0, y), heading);
    let count_text = count.to_string();
    let number = layout(painter, &count_text, HEADING, look.fg2, f32::INFINITY, 1);
    let x = (area.right() - 12.0 - number.size().x).round();
    paint_text(painter, pos2(x, y), number);
}

/// Returns where the lower part begins. In a low window it leaves out what would reach above `highest`.
fn paint_bottom(ui: &Ui, look: &Look, area: Rect, programs: &[OtherProgram], highest: f32) -> f32 {
    let painter = ui.painter();
    let version_text = concat!("Version ", env!("CARGO_PKG_VERSION"));
    let version = layout(painter, version_text, SMALL, look.fg3, f32::INFINITY, 1);
    let version_top = (area.bottom() - FOOTER_BOTTOM_GAP - version.size().y).round();
    if version_top < highest {
        return area.bottom();
    }
    paint_text(painter, pos2(area.left() + 12.0, version_top), version);
    let block_height = HEADING.line + HEADING_GAP + programs.len() as f32 * PROGRAM_ROW_HEIGHT;
    let heading_top = (version_top - HEADING_GAP - block_height).round();
    if programs.is_empty() || heading_top < highest {
        return version_top;
    }
    paint_heading(
        ui,
        look,
        area,
        "Other AI programs",
        programs.len(),
        heading_top,
    );
    let rows_top = heading_top + HEADING.line + HEADING_GAP;
    for (index, program) in programs.iter().enumerate() {
        let row_top = rows_top + index as f32 * PROGRAM_ROW_HEIGHT;
        paint_program_row(ui, look, area, program, row_top);
    }
    heading_top
}

fn paint_program_row(ui: &Ui, look: &Look, area: Rect, program: &OtherProgram, row_top: f32) {
    let row = Rect::from_min_size(
        pos2(area.left() + 10.0, row_top),
        vec2((area.width() - 20.0).max(0.0), PROGRAM_ROW_HEIGHT),
    );
    let id = ui.scope_id().with(("sidebar-program", program.id.as_str()));
    let _ = ui
        .interact(row, id, Sense::hover())
        .on_hover_text(program.hint.clone());
    let painter = ui.painter();
    let center_y = (row_top + PROGRAM_ROW_HEIGHT / 2.0).round();
    let center = pos2(area.left() + 12.0 + ICON_SIZE / 2.0, center_y);
    icon::WINDOW.paint(painter, center, ICON_SIZE, look.fg2);
    let pid_galley = program.pid.map(|pid| {
        let text = pid.to_string();
        layout(painter, &text, MONO, look.fg3, f32::INFINITY, 1)
    });
    let pid_left = pid_galley.as_ref().map_or(area.right() - 12.0, |galley| {
        area.right() - 12.0 - galley.size().x
    });
    if let Some(galley) = pid_galley {
        let at = pos2(pid_left.round(), (center_y - galley.size().y / 2.0).round());
        paint_text(painter, at, galley);
    }
    let name_left = area.left() + 40.0;
    let name_right = if program.pid.is_some() {
        pid_left - HEADING_GAP
    } else {
        area.right() - 12.0
    };
    let name = layout(
        painter,
        &program.name,
        MENU,
        look.fg2,
        (name_right - name_left).max(1.0),
        1,
    );
    let name_y = (center_y - name.size().y / 2.0).round();
    paint_text(painter, pos2(name_left, name_y), name);
}

fn show_chats(
    ui: &mut Ui,
    look: &Look,
    teams: &[Team<'_>],
    area: Rect,
    list: Rect,
    selected: Option<&str>,
) -> Option<String> {
    if teams.is_empty() || list.height() <= 0.0 {
        return None;
    }
    let box_width = (area.width() - 20.0).max(0.0);
    let layouts: Vec<BoxLayout> = teams
        .iter()
        .map(|team| layout_chat_box(ui.painter(), look, team, box_width))
        .collect();
    let content_height = layouts.iter().map(|layout| layout.height).sum::<f32>()
        + BOX_GAP * teams.len().saturating_sub(1) as f32;
    let clip = Rect::from_min_max(
        pos2(area.left(), list.top() - LIST_CLIP_INSET),
        pos2(area.right(), list.bottom() + LIST_CLIP_INSET),
    );
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(clip)
            .layout(Layout::top_down(Align::Min)),
    );
    child.shrink_clip_rect(clip);
    let output = egui::ScrollArea::vertical()
        .auto_shrink(false)
        .min_scrolled_height(0.0)
        .content_margin(0.0)
        .show(&mut child, |ui| {
            let origin = ui.max_rect().min;
            let _ = ui.allocate_exact_size(
                vec2(area.width(), content_height + 2.0 * LIST_CLIP_INSET),
                Sense::hover(),
            );
            let mut clicked = None;
            let mut top = origin.y + LIST_CLIP_INSET;
            for (team, layout) in teams.iter().zip(&layouts) {
                let rect = Rect::from_min_size(
                    pos2(area.left() + 10.0, top),
                    vec2(box_width, layout.height),
                );
                if let Some(id) = show_chat_box(ui, look, team, layout, rect, selected) {
                    clicked = Some(id);
                }
                top += layout.height + BOX_GAP;
            }
            clicked
        });
    output.inner
}

fn layout_chat_box(painter: &Painter, look: &Look, team: &Team<'_>, width: f32) -> BoxLayout {
    let inner_width = (width - 2.0 * BOX_PADDING_X).max(1.0);
    let line_text = chat_line(team);
    let title = layout(painter, &team.lead.title, STRONG, look.fg, inner_width, 2);
    let line = layout(painter, &line_text, SMALL, look.fg3, inner_width, 1);
    let crew_height = if team.crew.is_empty() {
        0.0
    } else {
        CREW_GAP + CREW_HEIGHT
    };
    let height = 2.0 * BOX_PADDING_Y + title.size().y + line.size().y + crew_height;
    BoxLayout {
        title,
        line,
        line_text,
        height,
    }
}

fn chat_line(team: &Team<'_>) -> String {
    let status = if team.chat.status == NodeStatus::Working {
        String::new()
    } else {
        team.chat.status_text.to_lowercase()
    };
    badge::joined(&[&team.chat.harness_name, &team.chat.folder, &status])
}

fn show_chat_box(
    ui: &mut Ui,
    look: &Look,
    team: &Team<'_>,
    layout: &BoxLayout,
    rect: Rect,
    selected: Option<&str>,
) -> Option<String> {
    let id = ui.scope_id().with(("sidebar-chat", team.lead.id.as_str()));
    let box_response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let is_hovered = box_response.hovered() || ui.rect_contains_pointer(rect);
    let fill = if is_hovered {
        Some(look.raised)
    } else if team.chat.running > 0 {
        Some(look.card)
    } else {
        None
    };

    let painter = ui.painter();
    if let Some(fill) = fill {
        painter.rect_filled(rect, CornerRadius::same(6), fill);
    }
    painter.rect_stroke(
        rect,
        CornerRadius::same(6),
        Stroke::new(1.0, look.line),
        StrokeKind::Inside,
    );
    let text_left = rect.left() + BOX_PADDING_X;
    paint_text(
        painter,
        pos2(text_left, rect.top() + BOX_PADDING_Y),
        layout.title.clone(),
    );
    let line_top = rect.top() + BOX_PADDING_Y + layout.title.size().y;
    paint_text(painter, pos2(text_left, line_top), layout.line.clone());

    let is_selected = selected == Some(team.lead.id.as_str());
    if is_selected || box_response.has_focus() {
        painter.rect_stroke(
            rect.expand(1.0),
            CornerRadius::same(7),
            Stroke::new(2.0, look.accent_line),
            StrokeKind::Outside,
        );
    }
    let title = team.lead.title.as_str();
    let line_text = layout.line_text.as_str();
    box_response.widget_info(|| {
        WidgetInfo::selected(
            Role::Button,
            true,
            is_selected,
            format!("{title}, {line_text}"),
        )
    });

    let behind = fill.unwrap_or(look.frame);
    let crew_clicked = if team.crew.is_empty() {
        None
    } else {
        let crew_top = line_top + layout.line.size().y + CREW_GAP;
        badge::crew_strip(
            ui,
            look,
            pos2(text_left, crew_top),
            5.0,
            &team.crew,
            selected,
            behind,
            "sidebar",
        )
    };
    crew_clicked.or_else(|| box_response.clicked().then(|| team.lead.id.clone()))
}
