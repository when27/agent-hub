//! The article of one version of the changelog: its head and its Markdown blocks.

use super::super::icon;
use super::super::paint_text;
use super::super::theme::{
    Face, HEADING, Icon, LEAD_TITLE, Look, PRESET_NAME, READING, STRONG, TEXT,
    format as text_format, layout,
};
use super::VersionView;
use super::markdown::{Block, Inline};
use eframe::egui::{
    Align, CornerRadius, Frame, Galley, Label, Layout, Margin, Role, ScrollArea, Sense, Stroke,
    TextFormat, Ui, WidgetInfo, pos2, text::LayoutJob, vec2,
};

const HEAD_GAP: f32 = 14.0;
const PARAGRAPH_GAP: f32 = 10.0;
const HEADING3_TOP: f32 = 22.0;
const HEADING_TOP: f32 = 18.0;
const HEADING_BOTTOM: f32 = 6.0;
const LIST_INDENT: f32 = 20.0;
const LIST_ITEM_GAP: f32 = 6.0;
const LIST_MARKER_GAP: f32 = 6.0;
const CODE_SIZE: f32 = 13.0;
const CODE_LINE: f32 = 18.0;
const CODE_BLOCK_RADIUS: u8 = 6;
const CODE_PAD_X: i8 = 12;
const CODE_PAD_Y: i8 = 10;
const INLINE_CODE_RADIUS: u8 = 3;
const INLINE_CODE_PAD_X: i8 = 4;
const INLINE_CODE_PAD_Y: i8 = 1;
const INSTALLED_ICON: f32 = 14.0;
const INSTALLED_GAP: f32 = 5.0;
const HEAD_GAP_X: f32 = 10.0;

pub(super) fn show(ui: &mut Ui, look: &Look, view: &VersionView<'_>) {
    show_head(ui, look, view);
    if !view.blocks.is_empty() {
        ui.add_space(HEAD_GAP);
        show_blocks(ui, look, view.blocks);
    }
}

/// The version, its date and whether it is installed, on one line or as many as they need.
fn show_head(ui: &mut Ui, look: &Look, view: &VersionView<'_>) {
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = HEAD_GAP_X;
        let width = ui.available_width();
        let rows = usize::MAX;
        let version = layout(
            ui.painter(),
            view.version,
            PRESET_NAME,
            look.fg,
            width,
            rows,
        );
        let line = baseline(&version);
        let (place, response) = ui.allocate_exact_size(version.size(), Sense::hover());
        response.widget_info(|| WidgetInfo::labeled(Role::Heading, true, view.version));
        paint_text(ui.painter(), place.min.round(), version);

        let mut show = |text: &str, kind, color, icon: Option<Icon>| {
            let word = layout(ui.painter(), text, kind, color, f32::INFINITY, 1);
            let indent = icon.map_or(0.0, |_| INSTALLED_ICON + INSTALLED_GAP);
            let size = vec2(indent + word.size().x, PRESET_NAME.line);
            let (place, response) = ui.allocate_exact_size(size, Sense::hover());
            response.widget_info(|| WidgetInfo::labeled(Role::Label, true, text));
            let at = place.min + vec2(indent, line - baseline(&word));
            if let Some(icon) = icon {
                let middle = at.y + word.size().y / 2.0;
                let center = pos2(place.left() + INSTALLED_ICON / 2.0, middle);
                icon.paint(ui.painter(), center.round(), INSTALLED_ICON, color);
            }
            paint_text(ui.painter(), at.round(), word);
        };
        if let Some(date) = view.date {
            show(&date_words(date), TEXT, look.fg3, None);
        }
        if view.installed {
            show("Installed", STRONG, look.done, Some(icon::CHECK));
        }
    });
}

/// How far below its top the letters of the first line stand.
fn baseline(words: &Galley) -> f32 {
    let row = words.rows.first();
    let letter = row.and_then(|row| Some(row.pos.y + row.glyphs.first()?.pos.y));
    letter.unwrap_or_default()
}

fn show_blocks(ui: &mut Ui, look: &Look, blocks: &[Block]) {
    let width = ui.available_width();
    let left = ui.cursor().min.x;
    let mut after_heading = false;
    for (index, block) in blocks.iter().enumerate() {
        let gap = block_gap(block, after_heading, index == 0);
        if gap > 0.0 {
            ui.add_space(gap);
        }
        match block {
            Block::Paragraph(inlines) => show_paragraph(ui, look, inlines, width),
            Block::Heading { level, inlines, .. } => {
                show_heading(ui, look, *level, inlines, width);
            }
            Block::List { ordered, items } => {
                show_list(ui, look, *ordered, items, width, left);
            }
            Block::Code(code) => show_code(ui, look, code, index),
        }
        after_heading = matches!(block, Block::Heading { .. });
    }
}

fn block_gap(block: &Block, after_heading: bool, is_first: bool) -> f32 {
    if is_first {
        return 0.0;
    }
    match block {
        Block::Heading { level: 3, .. } => HEADING3_TOP,
        Block::Heading { .. } => HEADING_TOP,
        _ if after_heading => HEADING_BOTTOM,
        _ => PARAGRAPH_GAP,
    }
}

fn show_paragraph(ui: &mut Ui, look: &Look, inlines: &[Inline], width: f32) {
    let job = inline_job(inlines, &text_format(READING, look.fg), look, width);
    if job.text.is_empty() {
        ui.add_space(READING.line);
    } else {
        ui.add(Label::new(job).wrap().selectable(true));
    }
}

fn show_heading(ui: &mut Ui, look: &Look, level: u8, inlines: &[Inline], width: f32) {
    let kind = if level == 3 { LEAD_TITLE } else { HEADING };
    let job = inline_job(inlines, &text_format(kind, look.fg), look, width);
    if job.text.is_empty() {
        ui.add_space(kind.line);
        return;
    }
    ui.add(Label::new(job).wrap().selectable(true));
}

fn show_list(
    ui: &mut Ui,
    look: &Look,
    ordered: bool,
    items: &[Vec<Inline>],
    width: f32,
    left: f32,
) {
    let content_width = (width - LIST_INDENT).max(1.0);
    for (index, inlines) in items.iter().enumerate() {
        if index > 0 {
            ui.add_space(LIST_ITEM_GAP);
        }
        let job = inline_job(inlines, &text_format(READING, look.fg), look, content_width);
        let top = ui.cursor().min.y;
        let row = ui.horizontal_top(|ui| {
            ui.spacing_mut().item_spacing = vec2(0.0, 0.0);
            ui.add_space(LIST_INDENT);
            ui.allocate_ui_with_layout(
                vec2(content_width, 0.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(content_width);
                    if job.text.is_empty() {
                        ui.add_space(READING.line);
                        None
                    } else {
                        Some(ui.add(Label::new(job).wrap().selectable(true)))
                    }
                },
            )
            .inner
        });
        let row_top = row.inner.map_or(top, |label| label.rect.top());
        if ordered {
            let text = format!("{}.", index + 1);
            let marker = layout(ui.painter(), &text, READING, look.fg3, f32::INFINITY, 1);
            let x = (left + LIST_INDENT - LIST_MARKER_GAP - marker.size().x).max(left);
            let y = row_top + (READING.line - marker.size().y) / 2.0;
            paint_text(ui.painter(), pos2(x.round(), y.round()), marker);
        } else {
            let center = pos2(
                (left + LIST_INDENT / 2.0).round(),
                (row_top + READING.line / 2.0).round(),
            );
            ui.painter().circle_filled(center, 2.0, look.fg3);
        }
    }
}

fn show_code(ui: &mut Ui, look: &Look, code: &str, block_index: usize) {
    Frame::new()
        .fill(look.inset)
        .corner_radius(CornerRadius::same(CODE_BLOCK_RADIUS))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ScrollArea::horizontal()
                .id_salt(("new_look_changelog_code", block_index))
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    Frame::new()
                        .inner_margin(Margin::symmetric(CODE_PAD_X, CODE_PAD_Y))
                        .show(ui, |ui| {
                            if code.is_empty() {
                                ui.add_space(0.0);
                            } else {
                                let format = TextFormat {
                                    font_id: Face::Mono.at(CODE_SIZE),
                                    color: look.fg,
                                    line_height: Some(CODE_LINE),
                                    ..Default::default()
                                };
                                let job = LayoutJob::single_section(code.to_owned(), format);
                                ui.add(Label::new(job).extend().selectable(true));
                            }
                        });
                });
        });
}

fn inline_job(inlines: &[Inline], base: &TextFormat, look: &Look, width: f32) -> LayoutJob {
    let mut job = LayoutJob::default();
    job.wrap.max_width = width.max(1.0);
    append_inlines(&mut job, inlines, base, look);
    job
}

fn append_inlines(job: &mut LayoutJob, inlines: &[Inline], base: &TextFormat, look: &Look) {
    for inline in inlines {
        match inline {
            Inline::Text(text) => append_text(job, text, base.clone()),
            Inline::Code(code) => {
                if code.is_empty() {
                    continue;
                }
                let mut format = base.clone();
                format.font_id = Face::Mono.at(CODE_SIZE);
                format.color = look.fg;
                format.background = look.inset;
                format.background_margin = Margin::symmetric(INLINE_CODE_PAD_X, INLINE_CODE_PAD_Y);
                format.background_corner_radius = CornerRadius::same(INLINE_CODE_RADIUS);
                job.append(code, 0.0, format);
            }
            Inline::Strong(inner) => {
                let mut strong = base.clone();
                strong.font_id = Face::Strong.at(base.font_id.size);
                append_inlines(job, inner, &strong, look);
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
                        format.color = look.fg2;
                        format.underline = Stroke::new(1.0, look.fg2);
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

/// `2026-12-25` as `25 December 2026`, and anything else as it is.
pub(super) fn date_words(date: &str) -> String {
    let words = || {
        let parts: Vec<&str> = date.split('-').collect();
        let [year, month, day] = parts[..] else {
            return None;
        };
        let is_date = [(year, 4), (month, 2), (day, 2)].iter().all(|(part, len)| {
            part.len() == *len && part.bytes().all(|byte| byte.is_ascii_digit())
        });
        let month = MONTHS.get(month.parse::<usize>().ok()?.checked_sub(1)?)?;
        let day: u32 = day.parse().ok()?;
        (is_date && (1..=31).contains(&day)).then(|| format!("{day} {month} {year}"))
    };
    words().unwrap_or_else(|| date.to_owned())
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

pub(super) fn is_https_url(url: &str) -> bool {
    url.get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https:"))
}
