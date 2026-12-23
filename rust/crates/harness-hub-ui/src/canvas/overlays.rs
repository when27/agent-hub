//! The floating canvas overlays: filter bar, HUD and empty-state quick presets.
//! Sizes come from the page CSS; all geometry is computed before the egui areas are shown so
//! pointer gestures can be blocked immediately, even on the first frame.

use super::filter::{self, FilterPill};
use super::node;
use super::{Canvas, CanvasInput};
use crate::state::{CanvasStats, NodeStatus, ProcessSummary, Tree, process_source_label};
use crate::theme::Palette;
use eframe::egui::{
    self, Color32, Context, CornerRadius, FontId, Id, Layout, Margin, Order, Painter, Pos2, Rect,
    Response, Sense, Shadow, Stroke, StrokeKind, Ui, UiBuilder, pos2, vec2,
};
use hub_protocol::{CanvasSources, ProcessSource};
use std::collections::HashSet;

pub const NARROW_WIDTH: f32 = 820.0;
const FILTER_MAX_W: f32 = 880.0;
const FILTER_PAD_X: f32 = 8.0;
const FILTER_PAD_Y: f32 = 6.0;
const FILTER_GAP: f32 = 8.0;
const SEARCH_H: f32 = 26.0;
const SEARCH_MIN_W: f32 = 140.0;
const SEARCH_MAX_W: f32 = 260.0;
const SEARCH_CLEAR_RESERVE: f32 = 26.0;
const PILL_H: f32 = 21.0;
const SOURCE_TAB_H: f32 = PILL_H;
const SOURCE_TAB_GAP: f32 = 4.0;
const SOURCE_TAB_PAD_X: f32 = 8.0;
const SOURCE_CHECK_SIZE: f32 = 13.0;
const SOURCE_CHECK_GAP: f32 = 3.0;
const SOURCE_LABEL_COUNT_GAP: f32 = 4.0;
const SOURCES: [ProcessSource; 3] = [
    ProcessSource::Mcp,
    ProcessSource::Foreign,
    ProcessSource::Unknown,
];
const HUD_GAP: f32 = 6.0;
const HUD_PAD_X: f32 = 8.0;
const HUD_PAD_Y: f32 = 6.0;
const HUD_BTN_H: f32 = 21.0;
const HUD_PRESET_H: f32 = 19.0;
const HUD_HELP_W: f32 = 24.0;
const EMPTY_ICON: f32 = 36.0;
const EMPTY_BODY: &str = "Prompt Claude Code, OpenAI Codex, Google Antigravity, or DeepSeek Harness to see its architect and helper tree here.";
const EMPTY_TITLE: &str = "Waiting for a harness";
const EMPTY_PRESETS: [(&str, &str); 3] = [
    ("low", "Low (up to 2 workers)"),
    ("medium", "Medium (up to 6 workers)"),
    ("high", "High (Blind Billboard)"),
];
const EMPTY_PRESET_H: f32 = 26.0;

/// The status line values the shell passes in with `Canvas::set_status`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StatusInfo {
    pub preset: String,
}

/// The interactive rectangles of the overlays from the last frame. Gestures check these before
/// touching the view, and tests use them to click the same widgets a user would.
#[derive(Debug, Clone, Default)]
pub struct OverlayHits {
    pub filter_bar: Option<Rect>,
    pub hud: Option<Rect>,
    pub empty_presets: Option<Rect>,
    pub search: Option<Rect>,
    pub search_clear: Option<Rect>,
    pub source_tabs: Vec<(Option<ProcessSource>, Rect)>,
    pub source_checks: Vec<(ProcessSource, Rect)>,
    pub filter_pills: Vec<(FilterPill, Rect)>,
    pub hud_preset: Option<Rect>,
    pub hud_follow: Option<Rect>,
    pub hud_shortcuts: Option<Rect>,
    pub empty_preset_buttons: Vec<(String, Rect)>,
}

/// A rectangle laid out by the wrapping flow used by the filter bar and the empty presets.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FlowItem {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub row: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FlowRow {
    pub y: f32,
    pub height: f32,
    pub width: f32,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FlowLayout {
    pub items: Vec<FlowItem>,
    pub rows: Vec<FlowRow>,
    pub height: f32,
}

/// Lay out boxes left to right, wrapping at `width` with `gap` between items and rows.
/// Items in one row are vertically centred in that row.
pub fn flow_layout(sizes: &[(f32, f32)], width: f32, gap: f32) -> FlowLayout {
    let width = if width.is_finite() && width > 0.0 {
        width
    } else {
        1.0
    };
    let gap = if gap.is_finite() && gap >= 0.0 {
        gap
    } else {
        0.0
    };
    let sizes: Vec<(f32, f32)> = sizes
        .iter()
        .map(|&(w, h)| {
            (
                if w.is_finite() && w > 0.0 { w } else { 0.0 },
                if h.is_finite() && h > 0.0 { h } else { 0.0 },
            )
        })
        .collect();
    if sizes.is_empty() {
        return FlowLayout::default();
    }
    let mut item_x = Vec::with_capacity(sizes.len());
    let mut item_row = Vec::with_capacity(sizes.len());
    let mut row_widths: Vec<f32> = Vec::new();
    let mut row_heights: Vec<f32> = Vec::new();
    let mut row = 0usize;
    let mut x = 0.0f32;
    let mut row_start = 0usize;
    for (index, &(w, h)) in sizes.iter().enumerate() {
        if index > row_start && x + w > width + 0.01 {
            row += 1;
            row_widths.push(x - gap);
            row_heights.push(0.0);
            x = 0.0;
            row_start = index;
        }
        if row_widths.len() <= row {
            row_widths.push(0.0);
            row_heights.push(0.0);
        }
        item_x.push(x);
        item_row.push(row);
        row_widths[row] = x + w;
        row_heights[row] = row_heights[row].max(h);
        x += w + gap;
    }
    let mut row_tops = Vec::with_capacity(row_widths.len());
    let mut y = 0.0f32;
    for height in &row_heights {
        row_tops.push(y);
        y += height + gap;
    }
    let height = (y - gap).max(0.0);
    let mut items = Vec::with_capacity(sizes.len());
    let mut rows = Vec::with_capacity(row_widths.len());
    for index in 0..row_widths.len() {
        rows.push(FlowRow {
            y: row_tops[index],
            height: row_heights[index],
            width: row_widths[index].max(0.0),
        });
    }
    for (index, &(w, h)) in sizes.iter().enumerate() {
        let row_index = item_row[index];
        let top = row_tops[row_index] + (row_heights[row_index] - h) / 2.0;
        items.push(FlowItem {
            x: item_x[index],
            y: top,
            w,
            h,
            row: row_index,
        });
    }
    FlowLayout {
        items,
        rows,
        height,
    }
}

/// Strip an optional `Preset:` prefix and surrounding whitespace.
fn clean_preset(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(prefix) = trimmed.get(..7)
        && prefix.eq_ignore_ascii_case("preset:")
    {
        return trimmed[7..].trim();
    }
    trimmed
}

/// The label shown after `Preset: `, or `None` when no preset is active.
pub fn preset_label(raw: &str) -> Option<String> {
    let cleaned = clean_preset(raw);
    if cleaned.is_empty() {
        return None;
    }
    match cleaned.to_ascii_lowercase().as_str() {
        "none" | "null" | "no preset" | "no-preset" => None,
        "low" => Some("Low".to_string()),
        "medium" => Some("Medium".to_string()),
        "high" => Some("High".to_string()),
        _ => Some(cleaned.to_string()),
    }
}

/// The lower-case preset id of the quick-preset buttons, when one of the three is selected.
pub fn preset_id(raw: &str) -> Option<&'static str> {
    let cleaned = clean_preset(raw);
    match cleaned.to_ascii_lowercase().as_str() {
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        _ => None,
    }
}

pub fn hud_preset_text(raw: &str) -> String {
    match preset_label(raw) {
        Some(label) => format!("Preset: {label}"),
        None => "No preset".to_string(),
    }
}

/// `collectCanvasStats` for visible trees. When the shell passes the state's own stats through
/// `Canvas::set_status`, panel groups come from the call records; here a panel node falls
/// back to its own id, like the page does without `node.call.info.panel`.
pub fn collect_canvas_stats(trees: &[Tree]) -> CanvasStats {
    let mut stats = CanvasStats::default();
    let mut panel_groups: HashSet<String> = HashSet::new();
    for tree in trees {
        if tree.lane.as_deref() == Some(crate::state::PROCESS_LANE) {
            continue;
        }
        for node in &tree.nodes {
            if node.kind == crate::state::NodeKind::Process {
                continue;
            }
            stats.total += 1;
            if node.running || node.status == NodeStatus::Working {
                stats.running += 1;
            }
            if node.status == NodeStatus::Done {
                stats.done += 1;
            }
            if matches!(node.status, NodeStatus::Failed | NodeStatus::Timeout) {
                stats.failed += 1;
            }
            if node.subtitle == "panel" {
                panel_groups.insert(node.id.clone());
            }
        }
    }
    stats.panels = panel_groups.len();
    stats
}

/// `formatHudStats`: `8 nodes · 1 running · 2 done · 1 failed · 2 panels`.
pub fn hud_stats_text(stats: &CanvasStats) -> String {
    let mut parts = vec![format!(
        "{} {}",
        stats.total,
        if stats.total == 1 { "node" } else { "nodes" }
    )];
    if stats.running > 0 {
        parts.push(format!("{} running", stats.running));
    }
    if stats.done > 0 {
        parts.push(format!("{} done", stats.done));
    }
    if stats.failed > 0 {
        parts.push(format!("{} failed", stats.failed));
    }
    if stats.panels > 0 {
        parts.push(format!(
            "{} {}",
            stats.panels,
            if stats.panels == 1 { "panel" } else { "panels" }
        ));
    }
    parts.join(" · ")
}

fn plain(rect: Rect) -> bool {
    rect.is_finite() && rect.is_positive()
}

fn finite_pos(pos: Pos2) -> Pos2 {
    if pos.x.is_finite() && pos.y.is_finite() {
        pos
    } else {
        Pos2::ZERO
    }
}

fn text_width(ctx: &Context, text: &str, font: FontId) -> f32 {
    let size = ctx.fonts_mut(|fonts| {
        fonts
            .layout_no_wrap(text.to_string(), font, Color32::WHITE)
            .size()
    });
    if size.x.is_finite() && size.x > 0.0 {
        size.x
    } else {
        0.0
    }
}

fn draw_card(painter: &Painter, rect: Rect, palette: &Palette, shadow: Shadow) {
    if !plain(rect) {
        return;
    }
    painter.add(shadow.as_shape(rect, CornerRadius::same(6)));
    painter.rect(
        rect,
        CornerRadius::same(6),
        palette.surface,
        Stroke::new(1.0, palette.border),
        StrokeKind::Inside,
    );
}

#[derive(Clone, Copy)]
struct ButtonColors {
    fill: Color32,
    border: Color32,
    text: Color32,
    hover_fill: Color32,
    hover_border: Color32,
    hover_text: Color32,
    radius: u8,
}

impl ButtonColors {
    fn resolve(
        self,
        active: bool,
        hovered: bool,
        focused: bool,
        palette: &Palette,
    ) -> (Color32, Color32, Color32) {
        if focused {
            return (self.fill, palette.accent, self.text);
        }
        if hovered {
            return (self.hover_fill, self.hover_border, self.hover_text);
        }
        let _ = active;
        (self.fill, self.border, self.text)
    }
}

fn button_colors(palette: &Palette, kind: ButtonKind, active: bool) -> ButtonColors {
    let radius = match kind {
        ButtonKind::Pill | ButtonKind::HudPreset | ButtonKind::EmptyPreset => 255,
        ButtonKind::HudButton => 4,
        ButtonKind::Clear => 4,
    };
    match (kind, active) {
        (ButtonKind::Pill, false) => ButtonColors {
            fill: Color32::TRANSPARENT,
            border: palette.border,
            text: palette.fg_muted,
            hover_fill: palette.surface_hover,
            hover_border: palette.border_strong,
            hover_text: palette.fg,
            radius,
        },
        (ButtonKind::Pill, true) => ButtonColors {
            fill: palette.accent_soft,
            border: palette.accent,
            text: palette.accent,
            hover_fill: palette.accent_soft,
            hover_border: palette.accent,
            hover_text: palette.accent,
            radius,
        },
        (ButtonKind::HudButton, false) => ButtonColors {
            fill: palette.surface,
            border: palette.border,
            text: palette.fg,
            hover_fill: palette.surface_hover,
            hover_border: palette.border_strong,
            hover_text: palette.fg,
            radius,
        },
        (ButtonKind::HudButton, true) => ButtonColors {
            fill: palette.accent_soft,
            border: palette.accent,
            text: palette.accent,
            hover_fill: palette.accent_soft,
            hover_border: palette.accent,
            hover_text: palette.accent,
            radius,
        },
        (ButtonKind::HudPreset, false) => ButtonColors {
            fill: palette.surface_subtle,
            border: palette.border,
            text: palette.fg_muted,
            hover_fill: palette.surface_subtle,
            hover_border: palette.border_strong,
            hover_text: palette.fg,
            radius,
        },
        (ButtonKind::HudPreset, true) => ButtonColors {
            fill: palette.accent_soft,
            border: palette.accent,
            text: palette.accent,
            hover_fill: palette.accent_soft,
            hover_border: palette.accent,
            hover_text: palette.accent,
            radius,
        },
        (ButtonKind::EmptyPreset, false) => ButtonColors {
            fill: palette.surface,
            border: palette.border,
            text: palette.fg,
            hover_fill: palette.surface_hover,
            hover_border: palette.border_strong,
            hover_text: palette.fg,
            radius,
        },
        (ButtonKind::EmptyPreset, true) => ButtonColors {
            fill: palette.accent_soft,
            border: palette.accent,
            text: palette.accent,
            hover_fill: palette.accent_soft,
            hover_border: palette.accent,
            hover_text: palette.accent,
            radius,
        },
        (ButtonKind::Clear, false) => ButtonColors {
            fill: Color32::TRANSPARENT,
            border: Color32::TRANSPARENT,
            text: palette.fg_muted,
            hover_fill: palette.surface_hover,
            hover_border: palette.border,
            hover_text: palette.fg,
            radius,
        },
        (ButtonKind::Clear, true) => ButtonColors {
            fill: Color32::TRANSPARENT,
            border: Color32::TRANSPARENT,
            text: palette.fg_muted,
            hover_fill: palette.surface_hover,
            hover_border: palette.border,
            hover_text: palette.fg,
            radius,
        },
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ButtonKind {
    Pill,
    HudButton,
    HudPreset,
    EmptyPreset,
    Clear,
}

fn activated(ui: &Ui, response: &Response, keys_enabled: bool) -> bool {
    response.clicked()
        || (keys_enabled
            && response.has_focus()
            && ui.input(|input| {
                input.key_pressed(egui::Key::Enter) || input.key_pressed(egui::Key::Space)
            }))
}

fn additive_modifier(ui: &Ui) -> bool {
    ui.input(|input| {
        let modifiers = input.modifiers;
        modifiers.command
            || modifiers.ctrl
            || modifiers.shift
            || input.events.iter().any(|event| {
                matches!(
                    event,
                    egui::Event::PointerButton {
                        button: egui::PointerButton::Primary,
                        pressed: false,
                        modifiers,
                        ..
                    } if modifiers.command || modifiers.ctrl || modifiers.shift
                )
            })
    })
}

fn draw_source_checkbox(
    painter: &Painter,
    rect: Rect,
    checked: bool,
    hovered: bool,
    focused: bool,
    palette: &Palette,
) {
    let radius = CornerRadius::same(3);
    if checked {
        painter.rect(
            rect,
            radius,
            palette.accent,
            Stroke::new(1.0, palette.accent),
            StrokeKind::Inside,
        );
        let center = rect.center();
        let stroke = Stroke::new(1.6, palette.accent_fg);
        painter.line_segment(
            [
                pos2(center.x - 3.2, center.y),
                pos2(center.x - 0.8, center.y + 2.4),
            ],
            stroke,
        );
        painter.line_segment(
            [
                pos2(center.x - 0.8, center.y + 2.4),
                pos2(center.x + 3.2, center.y - 2.4),
            ],
            stroke,
        );
    } else {
        let fill = if hovered {
            palette.surface_hover
        } else {
            palette.surface
        };
        let border = if hovered || focused {
            palette.border_strong
        } else {
            palette.border
        };
        painter.rect(
            rect,
            radius,
            fill,
            Stroke::new(1.0, border),
            StrokeKind::Inside,
        );
    }
    if focused {
        painter.rect_stroke(
            rect.expand(1.5),
            radius,
            Stroke::new(1.5, palette.accent),
            StrokeKind::Outside,
        );
    }
}

/// Draw one source tab group and return `(label_activated, checkbox_activated)`.
fn source_tab_button(
    ui: &mut Ui,
    tab: &SourceTabGeometry,
    sources: CanvasSources,
    label_font: FontId,
    count_font: FontId,
    keys_enabled: bool,
    palette: &Palette,
) -> (bool, bool) {
    let source = tab.source.expect("source tab");
    let active = sources.contains(source);
    let checkbox_rect = tab.checkbox.expect("source checkbox");
    let checkbox = ui.interact(
        checkbox_rect,
        ui.make_persistent_id(("canvas-source-check", source.id())),
        Sense::click(),
    );
    let label = ui.interact(
        tab.pill,
        ui.make_persistent_id(("canvas-source-tab", source.id())),
        Sense::click(),
    );
    let hovered = checkbox.hovered() || label.hovered();
    let focused = checkbox.has_focus() || label.has_focus();
    if hovered {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let colors = button_colors(palette, ButtonKind::Pill, active);
    let (fill, border, text_color) = colors.resolve(active, hovered, focused, palette);
    let painter = ui.painter();
    let radius = CornerRadius::same(colors.radius);
    if fill != Color32::TRANSPARENT || border != Color32::TRANSPARENT {
        painter.rect(
            tab.pill,
            radius,
            fill,
            Stroke::new(1.0, border),
            StrokeKind::Inside,
        );
    }
    draw_source_checkbox(
        painter,
        checkbox_rect,
        active,
        checkbox.hovered(),
        checkbox.has_focus(),
        palette,
    );
    let label_text = tab.count.map_or_else(
        || tab.label.to_owned(),
        |count| format!("{} {count}", tab.label),
    );
    let inner_left = tab.pill.left() + SOURCE_TAB_PAD_X;
    let inner_right = tab.pill.right() - SOURCE_TAB_PAD_X;
    let mut cursor_x = inner_left;
    if let Some(galley) = node::text_galley(
        painter,
        tab.label,
        label_font,
        text_color,
        (inner_right - inner_left).max(0.0),
    ) {
        let y = tab.pill.center().y - galley.size().y / 2.0;
        let width = galley.size().x;
        painter.galley(pos2(cursor_x, y), galley, text_color);
        cursor_x += width + SOURCE_LABEL_COUNT_GAP;
    }
    if let Some(count) = tab.count {
        let count_text = count.to_string();
        let count_color = if active {
            palette.accent
        } else {
            palette.fg_faint
        };
        if let Some(galley) = node::text_galley(
            painter,
            &count_text,
            count_font,
            count_color,
            (inner_right - cursor_x).max(0.0),
        ) {
            let y = tab.pill.center().y - galley.size().y / 2.0;
            painter.galley(pos2(cursor_x, y), galley, count_color);
        }
    }
    if focused {
        let union = Rect::from_min_max(checkbox_rect.min, tab.pill.max);
        painter.rect_stroke(
            union.expand(2.0),
            radius,
            Stroke::new(2.0, palette.accent),
            StrokeKind::Outside,
        );
    }
    let checkbox_label = format!("Include {}", tab.label);
    checkbox.widget_info(|| {
        egui::WidgetInfo::selected(egui::Role::CheckBox, true, active, checkbox_label.clone())
    });
    label.widget_info(|| {
        egui::WidgetInfo::selected(egui::Role::Button, true, active, label_text.clone())
    });
    let label_clicked = activated(ui, &label, keys_enabled);
    let checkbox_clicked = activated(ui, &checkbox, keys_enabled);
    let _ = label.on_hover_text(tab.tooltip.clone());
    let _ = checkbox.on_hover_text(tab.tooltip.clone());
    (label_clicked, checkbox_clicked)
}

fn overlay_button(
    ui: &mut Ui,
    rect: Rect,
    id: Id,
    label: &str,
    font: FontId,
    active: bool,
    kind: ButtonKind,
    palette: &Palette,
) -> Response {
    let response = ui.interact(rect, id, Sense::click());
    let colors = button_colors(palette, kind, active);
    let hovered = response.hovered();
    let focused = response.has_focus();
    if hovered {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    let (fill, border, text_color) = colors.resolve(active, hovered, focused, palette);
    let painter = ui.painter();
    let radius = CornerRadius::same(colors.radius);
    if fill != Color32::TRANSPARENT || border != Color32::TRANSPARENT {
        painter.rect(
            rect,
            radius,
            fill,
            Stroke::new(1.0, border),
            StrokeKind::Inside,
        );
    }
    if kind == ButtonKind::Clear {
        let r = 4.0;
        let center = rect.center();
        let stroke = Stroke::new(1.5, text_color);
        painter.line_segment(
            [
                pos2(center.x - r, center.y - r),
                pos2(center.x + r, center.y + r),
            ],
            stroke,
        );
        painter.line_segment(
            [
                pos2(center.x + r, center.y - r),
                pos2(center.x - r, center.y + r),
            ],
            stroke,
        );
    } else if let Some(galley) = node::text_galley(
        painter,
        label,
        font,
        text_color,
        (rect.width() - 4.0).max(0.0),
    ) {
        let pos = pos2(
            rect.center().x - galley.size().x / 2.0,
            rect.center().y - galley.size().y / 2.0,
        );
        painter.galley(pos, galley, text_color);
    }
    if focused {
        painter.rect_stroke(
            rect.expand(2.0),
            radius,
            Stroke::new(2.0, palette.accent),
            StrokeKind::Outside,
        );
    }
    let label = label.to_string();
    response.widget_info(|| {
        if active {
            egui::WidgetInfo::selected(egui::Role::Button, true, true, label.clone())
        } else {
            egui::WidgetInfo::labeled(egui::Role::Button, true, label.clone())
        }
    });
    response
}

struct FilterGeometry {
    card: Rect,
    search: Rect,
    clear: Option<Rect>,
    source_tabs: Vec<SourceTabGeometry>,
    pills: Vec<(FilterPill, Rect)>,
    count_pos: Pos2,
    count_text: String,
    count_color: Color32,
    count_font: FontId,
}

#[derive(Debug, Clone)]
struct SourceTabGeometry {
    source: Option<ProcessSource>,
    pill: Rect,
    checkbox: Option<Rect>,
    label: &'static str,
    count: Option<usize>,
    tooltip: String,
}

fn filter_geometry(
    ctx: &Context,
    view_rect: Rect,
    palette: &Palette,
    query: &str,
    result: &filter::FilterResult,
    process_summary: &ProcessSummary,
) -> Option<FilterGeometry> {
    if !view_rect.is_positive() {
        return None;
    }
    let narrow = view_rect.width() <= NARROW_WIDTH;
    let margin = if narrow { 8.0 } else { 12.0 };
    let outer_w = if narrow {
        (view_rect.width() - margin * 2.0).max(1.0)
    } else {
        (view_rect.width() - margin * 2.0).clamp(1.0, FILTER_MAX_W)
    };
    let card_pos = pos2(view_rect.left() + margin, view_rect.top() + margin);
    let inner_w = (outer_w - 2.0 - FILTER_PAD_X * 2.0).max(1.0);
    let inner_x = card_pos.x + 1.0 + FILTER_PAD_X;
    let inner_y = card_pos.y + 1.0 + FILTER_PAD_Y;

    let tab_font = FontId::proportional(11.0);
    let source_count_font = FontId::monospace(10.0);
    let all_w = text_width(ctx, "All", tab_font.clone()) + 18.0;
    let mut tab_sizes: Vec<(f32, f32)> = vec![(all_w, SOURCE_TAB_H)];
    for source in SOURCES {
        let label_w = text_width(ctx, process_source_label(source), tab_font.clone());
        let count_w = text_width(
            ctx,
            &process_summary.count(source).to_string(),
            source_count_font.clone(),
        );
        let pill_w = 18.0 + label_w + SOURCE_LABEL_COUNT_GAP + count_w;
        tab_sizes.push((SOURCE_CHECK_SIZE + SOURCE_CHECK_GAP + pill_w, SOURCE_TAB_H));
    }
    let tab_flow = flow_layout(&tab_sizes, inner_w, SOURCE_TAB_GAP);
    // Like the page, the tabs share the search row when they fit on one line; else they get rows of
    // their own above it.
    let tabs_inline = tab_flow.rows.len() == 1;
    let content_top = if tabs_inline || tab_flow.rows.is_empty() {
        0.0
    } else {
        tab_flow.height + FILTER_GAP
    };

    let search_w = ((inner_w * 0.3).clamp(SEARCH_MIN_W, SEARCH_MAX_W)).min(inner_w);
    let pill_font = FontId::proportional(11.0);
    let mut sizes: Vec<(f32, f32)> = Vec::with_capacity(FilterPill::ALL.len() + 2);
    if tabs_inline {
        sizes.push((tab_flow.rows[0].width, tab_flow.height));
    }
    sizes.push((search_w, SEARCH_H));
    for value in FilterPill::ALL {
        let w = text_width(ctx, value.label(), pill_font.clone()) + 18.0;
        sizes.push((w, PILL_H));
    }
    let flow = flow_layout(&sizes, inner_w, FILTER_GAP);
    let first = usize::from(tabs_inline);
    let (tabs_x, tabs_y) = match flow.items.first() {
        Some(item) if tabs_inline => (inner_x + item.x, inner_y + item.y),
        _ => (inner_x, inner_y),
    };

    let mut source_tabs: Vec<SourceTabGeometry> = Vec::with_capacity(4);
    let all_item = tab_flow.items.first().copied()?;
    source_tabs.push(SourceTabGeometry {
        source: None,
        pill: Rect::from_min_size(
            pos2(tabs_x + all_item.x, tabs_y + all_item.y),
            vec2(all_item.w, all_item.h),
        ),
        checkbox: None,
        label: "All",
        count: None,
        tooltip: "Show every kind".to_owned(),
    });
    for (index, source) in SOURCES.into_iter().enumerate() {
        let item = tab_flow.items.get(index + 1).copied()?;
        let group_left = tabs_x + item.x;
        let group_top = tabs_y + item.y;
        let checkbox = Rect::from_min_size(
            pos2(
                group_left,
                group_top + (item.h - SOURCE_CHECK_SIZE).max(0.0) / 2.0,
            ),
            vec2(SOURCE_CHECK_SIZE, SOURCE_CHECK_SIZE),
        );
        let pill_left = checkbox.right() + SOURCE_CHECK_GAP;
        let pill_w = (group_left + item.w - pill_left).max(1.0);
        let label = process_source_label(source);
        source_tabs.push(SourceTabGeometry {
            source: Some(source),
            pill: Rect::from_min_size(pos2(pill_left, group_top), vec2(pill_w, item.h)),
            checkbox: Some(checkbox),
            label,
            count: Some(process_summary.count(source)),
            tooltip: format!("Show only {label}. Ctrl+click or use the box to combine kinds."),
        });
    }

    let count_font = FontId::monospace(10.5);
    let count_text = filter::count_text(result.active, result.ids.len(), result.total);
    let count_w = text_width(ctx, &count_text, count_font.clone());
    let count_h = ctx.fonts_mut(|fonts| fonts.row_height(&count_font));
    let count_h = if count_h.is_finite() && count_h > 0.0 {
        count_h
    } else {
        14.0
    };
    let last_row = flow.rows.last().copied();
    let fits = last_row.is_some_and(|row| row.width + FILTER_GAP + count_w <= inner_w + 0.01);
    let mut total_h = flow.height;
    let count_pos = if let Some(row) = last_row.filter(|_| fits) {
        let x = if narrow {
            row.width + FILTER_GAP
        } else {
            (inner_w - count_w).max(0.0)
        };
        let y = row.y + (row.height - count_h).max(0.0) / 2.0;
        pos2(inner_x + x, inner_y + content_top + y)
    } else {
        let row_y = if flow.rows.is_empty() {
            0.0
        } else {
            flow.height + FILTER_GAP
        };
        total_h = row_y + count_h;
        let x = if narrow {
            0.0
        } else {
            (inner_w - count_w).max(0.0)
        };
        pos2(inner_x + x, inner_y + content_top + row_y)
    };
    total_h += content_top;
    let card_h = total_h + FILTER_PAD_Y * 2.0 + 2.0;
    let card = Rect::from_min_size(card_pos, vec2(outer_w, card_h));
    let search_item = flow.items.get(first).copied()?;
    let search = Rect::from_min_size(
        pos2(
            inner_x + search_item.x,
            inner_y + content_top + search_item.y,
        ),
        vec2(search_item.w, search_item.h),
    );
    let clear = if query.is_empty() {
        None
    } else {
        let size = 22.0;
        Some(Rect::from_min_size(
            pos2(search.right() - 2.0 - size, search.center().y - size / 2.0),
            vec2(size, size),
        ))
    };
    let mut pills = Vec::new();
    for (index, value) in FilterPill::ALL.into_iter().enumerate() {
        let item = flow.items.get(first + index + 1).copied()?;
        let rect = Rect::from_min_size(
            pos2(inner_x + item.x, inner_y + content_top + item.y),
            vec2(item.w, item.h),
        );
        pills.push((value, rect));
    }
    let count_color = if result.active {
        palette.accent
    } else {
        palette.fg_faint
    };
    Some(FilterGeometry {
        card,
        search,
        clear,
        source_tabs,
        pills,
        count_pos,
        count_text,
        count_color,
        count_font,
    })
}

fn select_all_text(ctx: &Context, id: Id, text: &str) {
    if let Some(mut state) = egui::TextEdit::load_state(ctx, id) {
        let range = egui::text::CCursorRange::two(
            egui::text::CCursor::new(0),
            egui::text::CCursor::new(text.chars().count()),
        );
        state.cursor.set_char_range(Some(range));
        state.store(ctx, id);
    }
}

impl Canvas {
    /// How much of the top of the view the filter bar covers, before it is drawn.
    pub(super) fn filter_bar_bottom(
        &self,
        ctx: &Context,
        view_rect: Rect,
        input: &CanvasInput<'_>,
    ) -> f64 {
        filter_geometry(
            ctx,
            view_rect,
            input.palette,
            &self.search_query,
            &self.filter_result,
            &input.process_summary,
        )
        .map_or(0.0, |geometry| {
            f64::from(geometry.card.bottom() - view_rect.top())
        })
    }

    /// The floating filter bar: search box, role/status pills and the match counter.
    pub(super) fn show_filter_bar(
        &mut self,
        ctx: &Context,
        view_rect: Rect,
        palette: &Palette,
        trees: &[Tree],
        sources: CanvasSources,
        process_summary: &ProcessSummary,
    ) -> (bool, Option<CanvasSources>) {
        if !view_rect.is_positive() {
            return (false, None);
        }
        let initial_result = filter::evaluate(trees, &self.search_query, self.filter_pill);
        let Some(geometry) = filter_geometry(
            ctx,
            view_rect,
            palette,
            &self.search_query,
            &initial_result,
            process_summary,
        ) else {
            return (false, None);
        };
        let mut query = std::mem::take(&mut self.search_query);
        let mut pill = self.filter_pill;
        let initial_query = query.clone();
        let initial_pill = pill;
        let focus_now = std::mem::take(&mut self.pending_focus_search);
        let mut enter_pressed = false;
        let mut recomputed: Option<filter::FilterResult> = None;
        let keys_enabled = !self.keys_suppressed;
        let mut escape_clear_selection = false;
        let mut source_choice: Option<CanvasSources> = None;

        let _ = egui::Area::new(Id::unique("canvas-filter-bar"))
            .order(Order::Middle)
            .fixed_pos(geometry.card.min)
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(geometry.card.size());
                draw_card(
                    ui.painter(),
                    geometry.card,
                    palette,
                    Shadow {
                        offset: [0, 2],
                        blur: 10,
                        spread: 0,
                        color: Color32::from_black_alpha(20),
                    },
                );
                let label_font = FontId::proportional(11.0);
                let source_count_font = FontId::monospace(10.0);
                for tab in &geometry.source_tabs {
                    if tab.source.is_none() {
                        let response = overlay_button(
                            ui,
                            tab.pill,
                            ui.make_persistent_id(("canvas-source-tab", "all")),
                            tab.label,
                            label_font.clone(),
                            sources.is_all(),
                            ButtonKind::Pill,
                            palette,
                        );
                        if activated(ui, &response, keys_enabled) {
                            let next = sources.next(None, false);
                            if next != sources {
                                source_choice = Some(next);
                            }
                        }
                        let _ = response.on_hover_text(tab.tooltip.clone());
                    } else {
                        let (label_clicked, checkbox_clicked) = source_tab_button(
                            ui,
                            tab,
                            sources,
                            label_font.clone(),
                            source_count_font.clone(),
                            keys_enabled,
                            palette,
                        );
                        if label_clicked || checkbox_clicked {
                            let add = checkbox_clicked || additive_modifier(ui);
                            let next = sources.next(tab.source, add);
                            if next != sources {
                                source_choice = Some(next);
                            }
                        }
                    }
                }
                let search_id = ui.make_persistent_id("canvas-search");
                let had_focus = ui.memory(|memory| memory.has_focus(search_id));
                let painter = ui.painter();
                painter.rect(
                    geometry.search,
                    CornerRadius::same(4),
                    palette.surface_subtle,
                    Stroke::new(1.0, palette.border),
                    StrokeKind::Inside,
                );
                let text_rect = Rect::from_min_max(
                    pos2(geometry.search.left() + 8.0, geometry.search.top() + 1.0),
                    pos2(
                        geometry.search.right() - SEARCH_CLEAR_RESERVE,
                        geometry.search.bottom() - 1.0,
                    ),
                );
                let output = ui
                    .scope_builder(
                        UiBuilder::new()
                            .max_rect(text_rect)
                            .layout(Layout::left_to_right(egui::Align::Center)),
                        |ui| {
                            egui::TextEdit::singleline(&mut query)
                                .id(search_id)
                                .frame(egui::Frame::NONE)
                                .margin(Margin::ZERO)
                                .font(FontId::proportional(12.0))
                                .text_color(palette.fg)
                                .event_filter(egui::EventFilter {
                                    horizontal_arrows: true,
                                    vertical_arrows: true,
                                    tab: false,
                                    escape: true,
                                })
                                .desired_width(text_rect.width().max(1.0))
                                .min_size(vec2(text_rect.width().max(1.0), text_rect.height()))
                                .return_key(None)
                                .hint_text(
                                    egui::RichText::new("Filter nodes… (/)")
                                        .color(palette.fg_faint),
                                )
                                .show(ui)
                        },
                    )
                    .inner;
                let mut request_focus = focus_now;
                let mut clear_clicked = false;
                if let Some(clear) = geometry.clear {
                    let response = overlay_button(
                        ui,
                        clear,
                        ui.make_persistent_id("canvas-search-clear"),
                        "",
                        FontId::proportional(11.0),
                        false,
                        ButtonKind::Clear,
                        palette,
                    );
                    if activated(ui, &response, keys_enabled) {
                        clear_clicked = true;
                    }
                    ui.ctx().set_cursor_icon(egui::CursorIcon::Default);
                }
                if clear_clicked {
                    query.clear();
                    request_focus = true;
                }
                let escape = keys_enabled && ui.input(|input| input.key_pressed(egui::Key::Escape));
                if escape && had_focus {
                    ui.input_mut(|input| {
                        input.consume_key(egui::Modifiers::NONE, egui::Key::Escape)
                    });
                    if query.is_empty() {
                        escape_clear_selection = true;
                    } else {
                        query.clear();
                        request_focus = true;
                    }
                }
                if request_focus {
                    output.response.request_focus();
                    if focus_now {
                        select_all_text(ui.ctx(), search_id, &query);
                    }
                }
                let enter = keys_enabled && ui.input(|input| input.key_pressed(egui::Key::Enter));
                if enter && output.response.has_focus() {
                    enter_pressed = true;
                    ui.input_mut(|input| {
                        input.consume_key(egui::Modifiers::NONE, egui::Key::Enter)
                    });
                }
                for (value, rect) in geometry.pills.clone() {
                    let response = overlay_button(
                        ui,
                        rect,
                        ui.make_persistent_id(("canvas-filter-pill", value.id())),
                        value.label(),
                        FontId::proportional(11.0),
                        pill == value,
                        ButtonKind::Pill,
                        palette,
                    );
                    if activated(ui, &response, keys_enabled) {
                        pill = value;
                    }
                }
                if let Some(galley) = node::text_galley(
                    ui.painter(),
                    &geometry.count_text,
                    geometry.count_font.clone(),
                    geometry.count_color,
                    (geometry.card.right() - geometry.count_pos.x).max(0.0),
                ) {
                    ui.painter()
                        .galley(geometry.count_pos, galley, geometry.count_color);
                }
                if query != initial_query || pill != initial_pill {
                    recomputed = Some(filter::evaluate(trees, &query, pill));
                }
            });

        self.search_query = query;
        self.filter_pill = pill;
        self.filter_result = recomputed.unwrap_or(initial_result);
        if enter_pressed {
            self.pending_search_enter = true;
        }
        let chosen_sources = source_choice.filter(|next| *next != sources);
        let covered_top = f64::from(geometry.card.bottom() - view_rect.top());
        if (covered_top - self.view.covered_top).abs() > 0.5 {
            // The bar grew or shrank, for example when its counter wrapped: fit again below it.
            self.view.covered_top = covered_top;
            if self.view.following && self.can_apply_requests() {
                self.apply_fit_now();
                ctx.request_repaint();
            }
        }
        self.overlay_hits.filter_bar = Some(geometry.card);
        self.overlay_hits.search = Some(geometry.search);
        self.overlay_hits.search_clear = geometry.clear;
        self.overlay_hits.source_tabs = geometry
            .source_tabs
            .iter()
            .map(|tab| (tab.source, tab.pill))
            .collect();
        self.overlay_hits.source_checks = geometry
            .source_tabs
            .iter()
            .filter_map(|tab| tab.source.zip(tab.checkbox))
            .collect();
        self.overlay_hits.filter_pills = geometry.pills;
        (escape_clear_selection, chosen_sources)
    }

    /// The bottom-right HUD: status stats, preset pill, Auto-fit toggle and `?` button.
    pub(super) fn show_hud(
        &mut self,
        ctx: &Context,
        view_rect: Rect,
        palette: &Palette,
        stats: &CanvasStats,
    ) {
        if !view_rect.is_positive() {
            return;
        }
        let narrow = view_rect.width() <= NARROW_WIDTH;
        let margin = if narrow { 8.0 } else { 14.0 };
        let max_outer_w = if narrow {
            (view_rect.width() - margin * 2.0).max(1.0)
        } else {
            (view_rect.width() - margin * 2.0).clamp(1.0, 560.0)
        };
        let stats_text = hud_stats_text(stats);
        let preset_text = hud_preset_text(&self.status.preset);
        let preset_active = preset_label(&self.status.preset).is_some();
        let follow_text = "Auto-fit";
        let help_text = "?";
        let stats_font = FontId::monospace(10.5);
        let button_font = FontId::proportional(10.5);
        let help_font = FontId::monospace(10.5);
        let stats_w = text_width(ctx, &stats_text, stats_font.clone());
        let preset_w = text_width(ctx, &preset_text, button_font.clone()) + 16.0;
        let follow_w = text_width(ctx, follow_text, button_font.clone()) + 18.0;
        let stats_min_w = 24.0;
        let min_outer = 2.0 + HUD_PAD_X * 2.0 + preset_w + follow_w + HUD_HELP_W + HUD_GAP * 3.0;
        let outer_w =
            ((min_outer + stats_w + stats_min_w).min(max_outer_w)).max(min_outer.min(max_outer_w));
        let outer_h = HUD_BTN_H + HUD_PAD_Y * 2.0 + 2.0;
        let outer = Rect::from_min_size(
            pos2(
                view_rect.right() - margin - outer_w,
                view_rect.bottom() - margin - outer_h,
            ),
            vec2(outer_w, outer_h),
        );
        let content_y = outer.top() + 1.0 + HUD_PAD_Y;
        let inner_left = outer.left() + 1.0 + HUD_PAD_X;
        let inner_right = outer.right() - 1.0 - HUD_PAD_X;
        let help = Rect::from_min_size(
            pos2(inner_right - HUD_HELP_W, content_y),
            vec2(HUD_HELP_W, HUD_BTN_H),
        );
        let follow = Rect::from_min_size(
            pos2(help.left() - HUD_GAP - follow_w, content_y),
            vec2(follow_w, HUD_BTN_H),
        );
        let preset = Rect::from_min_size(
            pos2(
                follow.left() - HUD_GAP - preset_w,
                content_y + (HUD_BTN_H - HUD_PRESET_H) / 2.0,
            ),
            vec2(preset_w, HUD_PRESET_H),
        );
        let stats_rect = Rect::from_min_max(
            pos2(inner_left, content_y),
            pos2(
                (preset.left() - HUD_GAP).max(inner_left),
                content_y + HUD_BTN_H,
            ),
        );
        let mut preset_clicked = false;
        let mut follow_clicked = false;
        let mut help_clicked = false;
        let _ = egui::Area::new(Id::unique("canvas-hud"))
            .order(Order::Middle)
            .fixed_pos(finite_pos(outer.min))
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(outer.size());
                draw_card(
                    ui.painter(),
                    outer,
                    palette,
                    Shadow {
                        offset: [0, 2],
                        blur: 12,
                        spread: 0,
                        color: Color32::from_black_alpha(30),
                    },
                );
                let stats_galley = node::text_galley(
                    ui.painter(),
                    &stats_text,
                    stats_font.clone(),
                    palette.fg_muted,
                    (stats_rect.width()).max(0.0),
                );
                if let Some(galley) = stats_galley {
                    let y = stats_rect.center().y - galley.size().y / 2.0;
                    ui.painter()
                        .galley(pos2(stats_rect.left(), y), galley, palette.fg_muted);
                }
                let preset_response = overlay_button(
                    ui,
                    preset,
                    ui.make_persistent_id("canvas-hud-preset"),
                    &preset_text,
                    button_font.clone(),
                    preset_active,
                    ButtonKind::HudPreset,
                    palette,
                );
                let keys_enabled = !self.keys_suppressed;
                if activated(ui, &preset_response, keys_enabled) {
                    preset_clicked = true;
                }
                let _ = preset_response.on_hover_text("Operation preset");
                let follow_response = overlay_button(
                    ui,
                    follow,
                    ui.make_persistent_id("canvas-hud-follow"),
                    follow_text,
                    button_font.clone(),
                    self.view.following,
                    ButtonKind::HudButton,
                    palette,
                );
                if activated(ui, &follow_response, keys_enabled) {
                    follow_clicked = true;
                }
                let follow_title = if self.view.following {
                    "Auto-fit is on — click to stop following"
                } else {
                    "Auto-fit tree to view"
                };
                let _ = follow_response.on_hover_text(follow_title);
                let help_response = overlay_button(
                    ui,
                    help,
                    ui.make_persistent_id("canvas-hud-shortcuts"),
                    help_text,
                    help_font.clone(),
                    false,
                    ButtonKind::HudButton,
                    palette,
                );
                if activated(ui, &help_response, keys_enabled) {
                    help_clicked = true;
                }
                let _ = help_response.on_hover_text("Keyboard shortcuts (?)");
            });
        if preset_clicked {
            self.pending_open_presets = true;
        }
        if follow_clicked {
            if self.view.following {
                self.view.following = false;
            } else {
                self.fit();
            }
        }
        if help_clicked {
            self.pending_shortcuts = true;
        }
        self.overlay_hits.hud = Some(outer);
        let hud = crate::layout::Rect {
            x: f64::from(outer.left() - view_rect.right()),
            y: f64::from(outer.top() - view_rect.bottom()),
            w: f64::from(outer.width()),
            h: f64::from(outer.height()),
        };
        if self.view.hud != Some(hud) {
            // The bar grew or shrank with its text: a node may be behind it now.
            self.view.hud = Some(hud);
            if self.view.following && !self.has_selection && self.can_apply_requests() {
                self.apply_fit_now();
                ctx.request_repaint();
            }
        }
        self.overlay_hits.hud_preset = Some(preset);
        self.overlay_hits.hud_follow = Some(follow);
        self.overlay_hits.hud_shortcuts = Some(help);
    }

    /// The empty canvas: icon, title, body and the quick preset pills.
    pub(super) fn show_empty(&mut self, ctx: &Context, view_rect: Rect, palette: &Palette) {
        if !view_rect.is_positive() {
            return;
        }
        let body_w = (view_rect.width() - 48.0).clamp(1.0, 360.0);
        let title_galley = ctx.fonts_mut(|fonts| {
            fonts.layout_no_wrap(
                EMPTY_TITLE.to_string(),
                FontId::proportional(15.0),
                palette.fg,
            )
        });
        let body_galley = ctx.fonts_mut(|fonts| {
            fonts.layout(
                EMPTY_BODY.to_string(),
                FontId::proportional(12.5),
                palette.fg_muted,
                body_w,
            )
        });
        let button_font = FontId::proportional(11.5);
        let mut sizes = Vec::new();
        for (_, label) in EMPTY_PRESETS {
            sizes.push((
                text_width(ctx, label, button_font.clone()) + 22.0,
                EMPTY_PRESET_H,
            ));
        }
        let max_presets_w = (view_rect.width() - 48.0).max(1.0);
        let flow = flow_layout(&sizes, max_presets_w, 8.0);
        let presets_w = if flow.rows.len() <= 1 {
            flow.rows
                .first()
                .map(|row| row.width.min(max_presets_w))
                .unwrap_or(0.0)
        } else {
            max_presets_w
        };
        let title_size = title_galley.size();
        let body_size = body_galley.size();
        let content_w = presets_w
            .max(title_size.x)
            .max(body_size.x)
            .max(EMPTY_ICON)
            .max(1.0);
        let total_h = EMPTY_ICON + 10.0 + title_size.y + 6.0 + body_size.y + 16.0 + flow.height;
        let center_x = view_rect.center().x;
        let top = view_rect.center().y - total_h / 2.0;
        let icon_rect = Rect::from_min_size(
            pos2(center_x - EMPTY_ICON / 2.0, top),
            vec2(EMPTY_ICON, EMPTY_ICON),
        );
        let title_pos = pos2(center_x - title_size.x / 2.0, top + EMPTY_ICON + 10.0);
        let body_pos = pos2(
            center_x - body_size.x / 2.0,
            top + EMPTY_ICON + 10.0 + title_size.y + 6.0,
        );
        let presets_top = top + EMPTY_ICON + 10.0 + title_size.y + 6.0 + body_size.y + 16.0;
        let presets_rect = Rect::from_min_size(
            pos2(center_x - presets_w / 2.0, presets_top),
            vec2(presets_w, flow.height),
        );
        let block_left = center_x - content_w / 2.0;
        let block = Rect::from_min_size(
            pos2(
                block_left
                    .min(icon_rect.left())
                    .min(title_pos.x)
                    .min(body_pos.x)
                    .min(presets_rect.left()),
                top,
            ),
            vec2(content_w.max(EMPTY_ICON), total_h),
        );
        let mut button_rects = Vec::new();
        for (index, (id, _)) in EMPTY_PRESETS.iter().enumerate() {
            let Some(item) = flow.items.get(index).copied() else {
                continue;
            };
            let row_shift = flow
                .rows
                .get(item.row)
                .map(|row| (presets_w - row.width) / 2.0)
                .unwrap_or(0.0);
            let rect = Rect::from_min_size(
                pos2(
                    presets_rect.left() + item.x + row_shift,
                    presets_rect.top() + item.y,
                ),
                vec2(item.w, item.h),
            );
            button_rects.push(((*id).to_string(), rect));
        }
        let active_id = preset_id(&self.status.preset);
        let mut chosen: Option<String> = None;
        let _ = egui::Area::new(Id::unique("canvas-empty-presets"))
            .order(Order::Middle)
            .fixed_pos(finite_pos(block.min))
            .constrain(false)
            .fade_in(false)
            .show(ctx, |ui| {
                ui.set_min_size(block.size());
                let painter = ui.painter();
                crate::canvas::paint::draw_empty_icon(painter, icon_rect, palette.fg_faint);
                painter.galley(title_pos, title_galley.clone(), palette.fg);
                painter.galley(body_pos, body_galley.clone(), palette.fg_muted);
                for (index, (id, label)) in EMPTY_PRESETS.iter().enumerate() {
                    let Some(rect) = button_rects.get(index).map(|(_, rect)| *rect) else {
                        continue;
                    };
                    let response = overlay_button(
                        ui,
                        rect,
                        ui.make_persistent_id(("canvas-empty-preset", *id)),
                        label,
                        button_font.clone(),
                        active_id == Some(*id),
                        ButtonKind::EmptyPreset,
                        palette,
                    );
                    if activated(ui, &response, !self.keys_suppressed) {
                        chosen = Some((*id).to_string());
                    }
                }
            });
        if let Some(id) = chosen {
            self.pending_preset = Some(id);
        }
        self.overlay_hits.empty_presets = Some(presets_rect);
        self.overlay_hits.empty_preset_buttons = button_rects;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flow_layout_wraps_and_centers_rows() {
        let sizes = [(100.0, 20.0), (100.0, 30.0), (100.0, 10.0), (100.0, 10.0)];
        let flow = flow_layout(&sizes, 250.0, 10.0);
        assert_eq!(flow.rows.len(), 2);
        assert_eq!(flow.rows[0].width, 210.0);
        assert_eq!(flow.rows[0].height, 30.0);
        assert_eq!(flow.items[0].y, 5.0);
        assert_eq!(flow.items[1].y, 0.0);
        assert_eq!(flow.items[2].x, 0.0);
        assert_eq!(flow.items[2].row, 1);
        assert_eq!(flow.height, 50.0);

        let empty = flow_layout(&[], 100.0, 8.0);
        assert!(empty.rows.is_empty());
        assert_eq!(empty.height, 0.0);
    }

    #[test]
    fn preset_labels_accept_ids_labels_and_clear_values() {
        assert_eq!(preset_label("low"), Some("Low".to_string()));
        assert_eq!(preset_label("MEDIUM"), Some("Medium".to_string()));
        assert_eq!(preset_label("Preset: High"), Some("High".to_string()));
        assert_eq!(preset_label(" high "), Some("High".to_string()));
        assert_eq!(preset_label("Custom"), Some("Custom".to_string()));
        assert_eq!(preset_label(""), None);
        assert_eq!(preset_label("none"), None);
        assert_eq!(preset_label("no preset"), None);
        assert_eq!(preset_id("High"), Some("high"));
        assert_eq!(preset_id("Preset: Low"), Some("low"));
        assert_eq!(preset_id("Custom"), None);
        assert_eq!(hud_preset_text(""), "No preset");
        assert_eq!(hud_preset_text("medium"), "Preset: Medium");
    }

    #[test]
    fn hud_stats_match_the_page_formatting() {
        assert_eq!(hud_stats_text(&CanvasStats::default()), "0 nodes");
        assert_eq!(
            hud_stats_text(&CanvasStats {
                total: 1,
                running: 1,
                done: 1,
                failed: 1,
                panels: 1,
            }),
            "1 node · 1 running · 1 done · 1 failed · 1 panel"
        );
        assert_eq!(
            hud_stats_text(&CanvasStats {
                total: 8,
                running: 1,
                done: 2,
                failed: 1,
                panels: 2,
            }),
            "8 nodes · 1 running · 2 done · 1 failed · 2 panels"
        );
    }

    #[test]
    fn canvas_stats_count_visible_nodes_and_statuses() {
        let mut node = crate::state::Node {
            id: "call:a".to_string(),
            kind: crate::state::NodeKind::Call,
            call_id: Some("a".to_string()),
            session_key: "s1".to_string(),
            parent_id: None,
            role: crate::state::NodeRole::Implementor,
            title: "A".to_string(),
            subtitle: String::new(),
            model: String::new(),
            effort: String::new(),
            access: String::new(),
            folder: String::new(),
            folder_full: String::new(),
            doing: String::new(),
            prompt: String::new(),
            steps: 0.0,
            steps_label: "0 steps".to_string(),
            review_label: None,
            started_at: 0.0,
            ended_at: None,
            status: NodeStatus::Working,
            status_text: "Working".to_string(),
            running: true,
            order: 0.0,
            process_id: None,
            provenance: String::new(),
            source: None,
            harness: String::new(),
            process_name: String::new(),
            description: String::new(),
            pid: None,
            last_seen_at: None,
            refreshing: false,
            program: String::new(),
            links: vec![],
            link_text: String::new(),
            process: None,
        };
        let mut done = node.clone();
        done.id = "call:b".to_string();
        done.status = NodeStatus::Done;
        done.running = false;
        let mut failed = node.clone();
        failed.id = "call:c".to_string();
        failed.status = NodeStatus::Failed;
        failed.running = false;
        failed.subtitle = "panel".to_string();
        let mut timeout = node.clone();
        timeout.id = "call:d".to_string();
        timeout.status = NodeStatus::Timeout;
        timeout.running = false;
        timeout.subtitle = "panel".to_string();
        node.subtitle = "panel".to_string();
        let tree = Tree {
            key: "s1".to_string(),
            root_id: Some("session:s1".to_string()),
            nodes: vec![node, done, failed, timeout],
            lane: None,
            state: None,
            refreshing: false,
            filtered: false,
            message: String::new(),
        };
        let stats = collect_canvas_stats(&[tree]);
        assert_eq!(
            stats,
            CanvasStats {
                total: 4,
                running: 1,
                done: 1,
                failed: 2,
                panels: 3,
            }
        );
        assert_eq!(collect_canvas_stats(&[]), CanvasStats::default());
    }
}
