//! The Changelog view: version table of contents and the safe Markdown subset of `page/views.js`.

use crate::theme::Palette;
use eframe::egui::{
    self, Align, Color32, CornerRadius, CursorIcon, FontFamily, FontId, Layout, Margin, RichText,
    ScrollArea, Sense, Stroke, TextFormat, Ui, text::LayoutJob,
};
use serde_json::Value;

const PAGE_PADDING_X: i8 = 28;
const PAGE_PADDING_TOP: i8 = 24;
const PAGE_PADDING_BOTTOM: i8 = 40;
const PAGE_MAX_WIDTH: f32 = 820.0;
const TOC_WIDTH: f32 = 170.0;
const LAYOUT_GAP: f32 = 20.0;
const WIDE_SCREEN_MIN: f32 = 960.0;
const WIDE_CONTAINER_MIN: f32 = 640.0;
const BODY_FONT_SIZE: f32 = 12.5;
const CODE_FONT_SIZE: f32 = 11.5;
const TOC_ITEM_FONT_SIZE: f32 = 12.0;
const TOC_ITEM_LINE_HEIGHT: f32 = 17.0;
const TOC_ITEM_PADDING_X: f32 = 8.0;
const LIST_MARKER_LEFT: f32 = 4.0;
const LIST_MARKER_WIDTH: f32 = 16.0;

/// Persistent state of the Changelog page.
///
/// The parsed Markdown and version list are kept between frames so a redraw does not parse the
/// whole changelog again.
#[derive(Debug, Default)]
pub struct Page {
    cache: Option<ParsedChangelog>,
}

impl Page {
    /// Draw the Changelog page from the raw `GET /changelog` JSON response.
    ///
    /// `version` is the fallback installed version when `data.version` is not a string.
    pub fn show(&mut self, ui: &mut Ui, palette: &Palette, data: &Value, version: &str) {
        let installed_version = data
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or(version);
        let markdown = data.get("markdown").and_then(Value::as_str).unwrap_or("");

        let stale = self.cache.as_ref().is_none_or(|cache| {
            cache.installed_version != installed_version || cache.markdown != markdown
        });
        if stale {
            self.cache = Some(ParsedChangelog::parse(markdown, installed_version));
        }
        let Some(parsed) = self.cache.as_ref() else {
            return;
        };

        let screen_width = ui.ctx().input(|input| input.viewport_rect().width());
        let available_width = ui.available_width();
        let wide = available_width > WIDE_SCREEN_MIN
            || (screen_width > WIDE_SCREEN_MIN && available_width >= WIDE_CONTAINER_MIN);
        let mut scroll_to = None;

        ui.painter()
            .rect_filled(ui.max_rect(), CornerRadius::ZERO, palette.bg);
        if wide {
            wide_layout(ui, palette, parsed, &mut scroll_to);
        } else {
            narrow_layout(ui, palette, parsed, &mut scroll_to);
        }
    }
}

fn page_frame(ui: &mut Ui, palette: &Palette, add_contents: impl FnOnce(&mut Ui)) {
    egui::Frame::new()
        .fill(palette.bg)
        .inner_margin(Margin {
            left: PAGE_PADDING_X,
            right: PAGE_PADDING_X,
            top: PAGE_PADDING_TOP,
            bottom: 0,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add_contents(ui);
        });
}

fn narrow_layout(
    ui: &mut Ui,
    palette: &Palette,
    parsed: &ParsedChangelog,
    scroll_to: &mut Option<String>,
) {
    egui::Frame::new()
        .fill(palette.bg)
        .inner_margin(Margin::ZERO)
        .show(ui, |ui| {
            ScrollArea::vertical()
                .id_salt("changelog_scroll")
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    egui::Frame::new()
                        .inner_margin(Margin {
                            left: PAGE_PADDING_X,
                            right: PAGE_PADDING_X,
                            top: PAGE_PADDING_TOP,
                            bottom: PAGE_PADDING_BOTTOM,
                        })
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            centered_panel(ui, |ui| {
                                ui.spacing_mut().item_spacing.y = 0.0;
                                let clicked = toc_box(ui, palette, &parsed.versions);
                                if let Some(anchor) = clicked {
                                    *scroll_to = Some(anchor);
                                }
                                ui.add_space(LAYOUT_GAP);

                                let target = scroll_to.take();
                                let scroll_rect =
                                    body_paper(ui, palette, &parsed.blocks, target.as_deref());
                                if let Some(rect) = scroll_rect {
                                    ui.scroll_to_rect(rect, Some(Align::Min));
                                }
                            });
                        });
                });
        });
}

fn wide_layout(
    ui: &mut Ui,
    palette: &Palette,
    parsed: &ParsedChangelog,
    scroll_to: &mut Option<String>,
) {
    page_frame(ui, palette, |ui| {
        let width = ui.available_width().min(PAGE_MAX_WIDTH);
        let height = ui.available_height();
        ui.vertical_centered(|ui| {
            ui.allocate_ui_with_layout(
                egui::vec2(width, height),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(width);
                    ui.horizontal_top(|ui| {
                        ui.spacing_mut().item_spacing.x = LAYOUT_GAP;
                        ui.allocate_ui_with_layout(
                            egui::vec2(TOC_WIDTH, ui.available_height()),
                            Layout::top_down(Align::Min),
                            |ui| {
                                ui.set_width(TOC_WIDTH);
                                ScrollArea::vertical()
                                    .id_salt("changelog_toc_scroll")
                                    .auto_shrink([false, false])
                                    .show(ui, |ui| {
                                        if let Some(anchor) = toc_box(ui, palette, &parsed.versions)
                                        {
                                            *scroll_to = Some(anchor);
                                        }
                                    });
                            },
                        );
                        // The body must not inherit the horizontal layout of the TOC row.
                        ui.vertical(|ui| {
                            ScrollArea::vertical()
                                .id_salt("changelog_body_scroll")
                                .auto_shrink([false, false])
                                .show(ui, |ui| {
                                    let target = scroll_to.take();
                                    let scroll_rect =
                                        body_paper(ui, palette, &parsed.blocks, target.as_deref());
                                    if let Some(rect) = scroll_rect {
                                        ui.scroll_to_rect(rect, Some(Align::Min));
                                    }
                                    ui.add_space(f32::from(PAGE_PADDING_BOTTOM));
                                });
                        });
                    });
                },
            );
        });
    });
}

fn centered_panel(ui: &mut Ui, add_contents: impl FnOnce(&mut Ui)) {
    let width = ui.available_width().min(PAGE_MAX_WIDTH);
    ui.vertical_centered(|ui| {
        ui.allocate_ui_with_layout(egui::vec2(width, 0.0), Layout::top_down(Align::Min), |ui| {
            ui.set_width(width);
            add_contents(ui);
        });
    });
}

fn toc_box(ui: &mut Ui, palette: &Palette, versions: &[TocEntry]) -> Option<String> {
    let mut clicked = None;
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::same(6))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 2.0;
            for version in versions {
                if let Some(anchor) = toc_item(ui, palette, version) {
                    clicked = Some(anchor);
                }
            }
        });
    clicked
}

fn toc_item(ui: &mut Ui, palette: &Palette, entry: &TocEntry) -> Option<String> {
    let row_width = ui.available_width();
    if row_width <= 1.0 {
        return None;
    }

    let badge = entry.installed.then(|| {
        ui.painter()
            .layout_job(badge_job(palette, "current", BadgeKind::Current))
    });
    let badge_width = badge.as_ref().map_or(0.0, |galley| galley.size().x);
    let gap = if badge.is_some() { 6.0 } else { 0.0 };
    let label_width = (row_width - 2.0 * TOC_ITEM_PADDING_X - badge_width - gap).max(20.0);

    let mut label_job = LayoutJob::single_section(
        entry.label.clone(),
        TextFormat {
            font_id: FontId::new(TOC_ITEM_FONT_SIZE, FontFamily::Monospace),
            color: Color32::PLACEHOLDER,
            line_height: Some(TOC_ITEM_LINE_HEIGHT),
            ..Default::default()
        },
    );
    label_job.wrap.max_width = label_width;
    let label = ui.painter().layout_job(label_job);
    let row_height = (label.size().y.max(TOC_ITEM_LINE_HEIGHT) + 10.0).max(26.0);

    let (rect, response) =
        ui.allocate_exact_size(egui::vec2(row_width, row_height), Sense::click());
    let response = response.on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, &entry.label));

    if response.hovered() {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface_hover);
    }
    let label_color = if response.hovered() {
        palette.fg
    } else {
        palette.fg_muted
    };
    let label_pos = egui::pos2(
        rect.left() + TOC_ITEM_PADDING_X,
        rect.top() + ((row_height - label.size().y) / 2.0),
    );
    ui.painter().galley(label_pos, label, label_color);
    if let Some(badge) = badge {
        let badge_pos = egui::pos2(
            rect.right() - TOC_ITEM_PADDING_X - badge.size().x,
            rect.top() + ((row_height - badge.size().y) / 2.0),
        );
        ui.painter().galley(badge_pos, badge, palette.accent);
    }
    response.clicked().then(|| entry.anchor.clone())
}

fn body_paper(
    ui: &mut Ui,
    palette: &Palette,
    blocks: &[Block],
    target: Option<&str>,
) -> Option<egui::Rect> {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin {
            left: 20,
            right: 20,
            top: 16,
            bottom: 16,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 0.0;
            render_blocks(ui, palette, blocks, target)
        })
        .inner
}

fn render_blocks(
    ui: &mut Ui,
    palette: &Palette,
    blocks: &[Block],
    target: Option<&str>,
) -> Option<egui::Rect> {
    let mut scroll_rect = None;
    let mut previous_bottom = 0.0_f32;
    for (index, block) in blocks.iter().enumerate() {
        let first = index == 0;
        let (top, bottom) = block_margins(block, first);
        let gap = if first { top } else { top.max(previous_bottom) };
        if gap > 0.0 {
            ui.add_space(gap);
        }
        match block {
            Block::Code(code) => render_code_block(ui, palette, code, index),
            Block::Heading {
                level,
                inlines,
                anchor,
                installed,
            } => {
                let rect = render_heading(ui, palette, *level, inlines, *installed, first);
                if let (Some(anchor), Some(wanted)) = (anchor.as_deref(), target)
                    && anchor == wanted
                    && scroll_rect.is_none()
                {
                    scroll_rect = Some(rect);
                }
            }
            Block::List { ordered, items } => render_list(ui, palette, *ordered, items),
            Block::Paragraph(inlines) => render_paragraph(ui, palette, inlines),
        }
        previous_bottom = bottom;
    }
    if previous_bottom > 0.0 {
        ui.add_space(previous_bottom);
    }
    scroll_rect
}

fn block_margins(block: &Block, first: bool) -> (f32, f32) {
    match block {
        Block::Code(_) => (8.0, 8.0),
        Block::Heading { level: 1, .. } => (0.0, 12.0),
        Block::Heading { level: 2, .. } => (if first { 0.0 } else { 22.0 }, 8.0),
        Block::Heading { level: 3, .. } => (14.0, 6.0),
        Block::Heading { .. } => (12.0, 4.0),
        Block::List { .. } => (6.0, 6.0),
        Block::Paragraph(_) => (6.0, 6.0),
    }
}

fn heading_style(palette: &Palette, level: u8) -> (f32, Color32) {
    match level {
        1 => (18.0, palette.fg),
        2 => (15.0, palette.fg),
        3 => (13.0, palette.fg_muted),
        4 => (12.5, palette.fg),
        5 => (11.5, palette.fg),
        _ => (10.5, palette.fg),
    }
}

fn render_heading(
    ui: &mut Ui,
    palette: &Palette,
    level: u8,
    inlines: &[Inline],
    installed: bool,
    first: bool,
) -> egui::Rect {
    if level == 2 && !first {
        let (line, _) =
            ui.allocate_exact_size(egui::vec2(ui.available_width(), 1.0), Sense::hover());
        ui.painter().hline(
            line.x_range(),
            line.center().y,
            Stroke::new(1.0, palette.border),
        );
        ui.add_space(12.0);
    }

    let (size, color) = heading_style(palette, level);
    let line_height = (size * 1.45).round();
    let base = text_format(size, color, line_height);
    let badge_galley = installed.then(|| {
        ui.painter()
            .layout_job(badge_job(palette, "installed", BadgeKind::Installed))
    });
    let badge_width = badge_galley.as_ref().map_or(0.0, |galley| galley.size().x);
    let gap = if badge_galley.is_some() { 8.0 } else { 0.0 };
    let text_width = (ui.available_width() - badge_width - gap).max(20.0);
    let job = inline_job(palette, inlines, &base, Some(text_width));
    let text_galley = ui.painter().layout_job(job);
    let row = ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing.x = gap;
        let text_response = if text_galley.is_empty() {
            ui.allocate_exact_size(egui::vec2(0.0, line_height), Sense::hover())
                .1
        } else {
            ui.add(egui::Label::new(text_galley).selectable(true))
        };
        if let Some(badge) = badge_galley {
            ui.add(egui::Label::new(badge).selectable(false));
        }
        text_response
    });
    row.inner.rect
}

fn render_paragraph(ui: &mut Ui, palette: &Palette, inlines: &[Inline]) {
    let base = paragraph_base(palette);
    let job = inline_job(palette, inlines, &base, None);
    if job.text.is_empty() {
        ui.add_space(base.line_height.unwrap_or(BODY_FONT_SIZE * 1.55));
        return;
    }
    ui.add(egui::Label::new(job).wrap().selectable(true));
}

fn render_list(ui: &mut Ui, palette: &Palette, ordered: bool, items: &[Vec<Inline>]) {
    let base = list_base(palette);
    for (index, inlines) in items.iter().enumerate() {
        if index > 0 {
            ui.add_space(4.0);
        }
        let marker = if ordered {
            format!("{}.", index + 1)
        } else {
            "•".to_owned()
        };
        let marker_job = LayoutJob::single_section(
            marker,
            TextFormat {
                font_id: FontId::new(BODY_FONT_SIZE, FontFamily::Proportional),
                color: palette.fg,
                line_height: base.line_height,
                ..Default::default()
            },
        );
        ui.horizontal_top(|ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            ui.add_space(LIST_MARKER_LEFT);
            ui.allocate_ui_with_layout(
                egui::vec2(LIST_MARKER_WIDTH, 0.0),
                Layout::top_down(Align::Max),
                |ui| {
                    ui.set_width(LIST_MARKER_WIDTH);
                    ui.add(egui::Label::new(marker_job).selectable(false));
                },
            );
            let content_width = ui.available_width();
            let job = inline_job(palette, inlines, &base, Some(content_width));
            ui.allocate_ui_with_layout(
                egui::vec2(content_width, 0.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(content_width);
                    if job.text.is_empty() {
                        ui.add_space(base.line_height.unwrap_or(BODY_FONT_SIZE * 1.5));
                    } else {
                        ui.add(egui::Label::new(job).wrap().selectable(true));
                    }
                },
            );
        });
    }
}

fn render_code_block(ui: &mut Ui, palette: &Palette, code: &str, block_index: usize) {
    egui::Frame::new()
        .fill(palette.code_bg)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ScrollArea::horizontal()
                .id_salt(("changelog_code", block_index))
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    egui::Frame::new()
                        .inner_margin(Margin::symmetric(12, 10))
                        .show(ui, |ui| {
                            if code.is_empty() {
                                ui.add_space(0.0);
                            } else {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(code)
                                            .monospace()
                                            .size(CODE_FONT_SIZE)
                                            .color(palette.fg),
                                    )
                                    .extend()
                                    .selectable(true),
                                );
                            }
                        });
                });
        });
}

fn text_format(size: f32, color: Color32, line_height: f32) -> TextFormat {
    TextFormat {
        font_id: FontId::new(size, FontFamily::Proportional),
        color,
        line_height: Some(line_height),
        ..Default::default()
    }
}

fn paragraph_base(palette: &Palette) -> TextFormat {
    text_format(BODY_FONT_SIZE, palette.fg, (BODY_FONT_SIZE * 1.55).round())
}

fn list_base(palette: &Palette) -> TextFormat {
    text_format(BODY_FONT_SIZE, palette.fg, (BODY_FONT_SIZE * 1.5).round())
}

fn inline_job(
    palette: &Palette,
    inlines: &[Inline],
    base: &TextFormat,
    max_width: Option<f32>,
) -> LayoutJob {
    let mut job = LayoutJob::default();
    if let Some(width) = max_width {
        job.wrap.max_width = width;
    }
    append_inlines(&mut job, palette, inlines, base);
    job
}

fn append_inlines(job: &mut LayoutJob, palette: &Palette, inlines: &[Inline], base: &TextFormat) {
    for inline in inlines {
        match inline {
            Inline::Text(text) => append_text(job, text, base.clone()),
            Inline::Code(code) => {
                if code.is_empty() {
                    continue;
                }
                let mut format = base.clone();
                format.font_id = FontId::new(CODE_FONT_SIZE, FontFamily::Monospace);
                format.color = palette.fg;
                format.background = palette.code_bg;
                format.background_margin = Margin::symmetric(4, 1);
                format.background_corner_radius = CornerRadius::same(3);
                format.background_stroke = Stroke::new(1.0, palette.border);
                job.append(code, 0.0, format);
            }
            Inline::Strong(inner) => {
                // egui uses colour for strong text. Our default and strong theme colours coincide.
                let mut strong = base.clone();
                strong.color = if palette.bg.r() < 128 {
                    Color32::WHITE
                } else {
                    Color32::BLACK
                };
                strong.extra_letter_spacing = 0.5;
                append_inlines(job, palette, inner, &strong);
            }
            Inline::Link { label, url } => {
                if is_https_url(url) {
                    let text = if label.is_empty() {
                        url.clone()
                    } else {
                        format!("{label} ({url})")
                    };
                    if !text.is_empty() {
                        let mut format = base.clone();
                        format.color = palette.fg_muted;
                        format.underline = Stroke::new(1.0, palette.fg_muted);
                        job.append(&text, 0.0, format);
                    }
                } else {
                    let text = if label.is_empty() { url } else { label };
                    append_text(job, text, base.clone());
                }
            }
        }
    }
}

fn append_text(job: &mut LayoutJob, text: &str, format: TextFormat) {
    if !text.is_empty() {
        job.append(text, 0.0, format);
    }
}

fn is_https_url(url: &str) -> bool {
    url.get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https:"))
}

fn badge_job(palette: &Palette, text: &str, kind: BadgeKind) -> LayoutJob {
    let (size, horizontal_margin, stroke) = match kind {
        BadgeKind::Current => (10.0, 4, Stroke::NONE),
        BadgeKind::Installed => (10.5, 6, Stroke::new(1.0, palette.border)),
    };
    LayoutJob::single_section(
        text.to_owned(),
        TextFormat {
            font_id: FontId::new(size, FontFamily::Proportional),
            color: palette.accent,
            background: palette.accent_soft,
            background_margin: Margin::symmetric(horizontal_margin, 1),
            background_corner_radius: CornerRadius::same(3),
            background_stroke: stroke,
            ..Default::default()
        },
    )
}

#[derive(Clone, Copy)]
enum BadgeKind {
    Current,
    Installed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Inline {
    Text(String),
    Code(String),
    Strong(Vec<Inline>),
    Link { label: String, url: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TocEntry {
    anchor: String,
    label: String,
    installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Block {
    Code(String),
    Heading {
        level: u8,
        inlines: Vec<Inline>,
        anchor: Option<String>,
        installed: bool,
    },
    List {
        ordered: bool,
        items: Vec<Vec<Inline>>,
    },
    Paragraph(Vec<Inline>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedChangelog {
    installed_version: String,
    markdown: String,
    blocks: Vec<Block>,
    versions: Vec<TocEntry>,
}

impl ParsedChangelog {
    fn parse(markdown: &str, installed_version: &str) -> Self {
        let normalized = markdown.replace("\r\n", "\n");
        let lines: Vec<&str> = normalized.split('\n').collect();
        let mut blocks = Vec::new();
        let mut versions = Vec::new();
        let mut heading_seq = 0u32;
        let mut i = 0usize;

        while i < lines.len() {
            let line = lines[i];
            if line.trim().is_empty() {
                i += 1;
                continue;
            }

            if let Some(mark) = fence_marker(line) {
                let mut code_lines = Vec::new();
                i += 1;
                while i < lines.len() && !lines[i].trim().starts_with(mark) {
                    code_lines.push(lines[i]);
                    i += 1;
                }
                if i < lines.len() {
                    i += 1;
                }
                blocks.push(Block::Code(code_lines.join("\n")));
                continue;
            }

            if let Some((level, text)) = heading_parts(line) {
                let inlines = parse_inlines(text);
                let mut anchor = None;
                let mut installed = false;
                if level == 2 {
                    heading_seq += 1;
                    let anchor_id = format!("cl-v-{heading_seq}");
                    let label = version_label(text);
                    installed = !installed_version.is_empty()
                        && (label.as_str() == installed_version
                            || text.starts_with(installed_version));
                    versions.push(TocEntry {
                        anchor: anchor_id.clone(),
                        label,
                        installed,
                    });
                    anchor = Some(anchor_id);
                }
                blocks.push(Block::Heading {
                    level,
                    inlines,
                    anchor,
                    installed,
                });
                i += 1;
                continue;
            }

            if let Some(item) = list_item(line) {
                let ordered = item.ordered;
                let mut items = Vec::new();
                while i < lines.len() {
                    let Some(next) = list_item(lines[i]) else {
                        break;
                    };
                    if next.ordered != ordered {
                        break;
                    }
                    let mut item = vec![next.text];
                    i += 1;
                    while i < lines.len() && continues_text(lines[i]) {
                        item.push(lines[i].trim());
                        i += 1;
                    }
                    items.push(parse_inlines(&item.join(" ")));
                }
                blocks.push(Block::List { ordered, items });
                continue;
            }

            let mut para_lines = vec![line];
            i += 1;
            while i < lines.len() && continues_text(lines[i]) {
                para_lines.push(lines[i]);
                i += 1;
            }
            let paragraph = para_lines.join(" ");
            blocks.push(Block::Paragraph(parse_inlines(&paragraph)));
        }

        Self {
            installed_version: installed_version.to_owned(),
            markdown: markdown.to_owned(),
            blocks,
            versions,
        }
    }
}

/// Whether a line carries on the paragraph or list item before it, as lines of a wrapped file do.
fn continues_text(line: &str) -> bool {
    !line.trim().is_empty()
        && heading_parts(line).is_none()
        && fence_marker(line).is_none()
        && list_item(line).is_none()
}

fn parse_inlines(text: &str) -> Vec<Inline> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut i = 0usize;

    while i < text.len() {
        let rest = &text[i..];
        let mut handled = false;

        if rest.starts_with('`')
            && let Some(rel) = rest[1..].find('`')
        {
            let close = i + 1 + rel;
            flush_text(&mut out, &mut buf);
            out.push(Inline::Code(text[i + 1..close].to_owned()));
            i = close + 1;
            handled = true;
        }

        if !handled
            && rest.starts_with('[')
            && let Some(rel_mid) = rest[1..].find("](")
        {
            let mid = i + 1 + rel_mid;
            if let Some(rel_end) = text[mid + 2..].find(')') {
                let end = mid + 2 + rel_end;
                let label = &text[i + 1..mid];
                let url = text[mid + 2..end].trim();
                flush_text(&mut out, &mut buf);
                out.push(Inline::Link {
                    label: label.to_owned(),
                    url: url.to_owned(),
                });
                i = end + 1;
                handled = true;
            }
        }

        if !handled
            && rest.starts_with("**")
            && let Some(rel_close) = rest[2..].find("**")
            && rel_close > 0
        {
            let close = i + 2 + rel_close;
            flush_text(&mut out, &mut buf);
            out.push(Inline::Strong(parse_inlines(&text[i + 2..close])));
            i = close + 2;
            handled = true;
        }

        if !handled {
            let ch = rest.chars().next().expect("non-empty remaining slice");
            buf.push(ch);
            i += ch.len_utf8();
        }
    }

    flush_text(&mut out, &mut buf);
    out
}

fn flush_text(out: &mut Vec<Inline>, buf: &mut String) {
    if !buf.is_empty() {
        out.push(Inline::Text(std::mem::take(buf)));
    }
}

fn fence_marker(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let first = trimmed.as_bytes().first().copied()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let run = trimmed.bytes().take_while(|byte| *byte == first).count();
    if run >= 3 { trimmed.get(..run) } else { None }
}

fn heading_parts(line: &str) -> Option<(u8, &str)> {
    let hashes = line.bytes().take_while(|byte| *byte == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &line[hashes..];
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    Some((hashes as u8, rest.trim()))
}

struct ListMatch<'a> {
    ordered: bool,
    text: &'a str,
}

fn list_item(line: &str) -> Option<ListMatch<'_>> {
    let trimmed = line.trim_start();
    let first = trimmed.chars().next()?;
    if matches!(first, '-' | '*' | '+') {
        let rest = &trimmed[first.len_utf8()..];
        let text = rest.trim_start();
        if text.len() == rest.len() {
            return None;
        }
        return Some(ListMatch {
            ordered: false,
            text,
        });
    }
    if !first.is_ascii_digit() {
        return None;
    }
    let digits_end = trimmed
        .find(|ch: char| !ch.is_ascii_digit())
        .unwrap_or(trimmed.len());
    let rest = &trimmed[digits_end..];
    let marker = rest.chars().next()?;
    if marker != '.' && marker != ')' {
        return None;
    }
    let after_marker = &rest[marker.len_utf8()..];
    let text = after_marker.trim_start();
    if text.len() == after_marker.len() {
        return None;
    }
    Some(ListMatch {
        ordered: true,
        text,
    })
}

fn version_label(text: &str) -> String {
    leading_version(text).unwrap_or(text).to_owned()
}

fn leading_version(text: &str) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    for group in 0..3 {
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        if group < 2 {
            if bytes.get(index) != Some(&b'.') {
                return None;
            }
            index += 1;
        }
    }
    text.get(..index)
}

#[cfg(test)]
mod tests;
