//! The Changelog page of the new look: the versions on the left, one of them on the right.

mod article;
mod markdown;
#[cfg(test)]
mod markdown_tests;
#[cfg(test)]
mod tests;

use super::controls::{Button, arrow_step, focus_ring, list};
use super::motion;
use super::page;
use super::paint_text;
use super::theme::{Look, MONO, SMALL, STRONG, TEXT, layout};
use eframe::egui::{
    self, Align, Color32, CornerRadius, CursorIcon, Key, Layout, Margin, Rect, Role, ScrollArea,
    Sense, Ui, UiBuilder, Vec2, WidgetInfo, pos2, vec2,
};
use markdown::{Block, Inline, ParsedChangelog};
use serde_json::Value;

const WIDE_MIN: f32 = 700.0;
const VERSIONS_WIDTH: f32 = 190.0;
const VERSIONS_GAP: f32 = 28.0;
const ARTICLE_MOST_WIDTH: f32 = 720.0;
const MOST_WIDTH: f32 = ARTICLE_MOST_WIDTH + 2.0 * page::MARGIN.left as f32;
const LIST_MOST_WIDTH: f32 = 240.0;
const LIST_GAP: f32 = 14.0;
const ROW_HEIGHT: f32 = 34.0;
const INSTALLED_ROW_HEIGHT: f32 = 44.0;
const ROW_SIDE: f32 = 10.0;
const ROW_RADIUS: u8 = 6;
const ROW_TEXT_GAP: f32 = 6.0;
const SCROLL_SALT: &str = "new_look_changelog";

/// What the page shows. The shell knows it.
pub(crate) struct Facts<'a> {
    /// The hub's answer to `GET /changelog`, once it is there.
    pub log: Option<&'a Value>,
    /// The version of the hub that runs, for an answer without one.
    pub version: &'a str,
    pub is_loading: bool,
    pub error: Option<&'a str>,
}

struct Cache {
    parsed: ParsedChangelog,
    versions: Vec<VersionMeta>,
}

impl Cache {
    fn new(markdown: &str, installed_version: &str) -> Self {
        let parsed = ParsedChangelog::parse(markdown, installed_version);
        let versions = version_metas(&parsed);
        Self { parsed, versions }
    }
}

#[derive(Default)]
pub(super) struct Page {
    scroll: page::Scroll,
    cache: Option<Cache>,
    chosen: Option<String>,
}

impl Page {
    /// Returns whether the user wants to load it again.
    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> bool {
        let Some(log) = facts.log else {
            let mut retry = false;
            let is_loading = facts.is_loading || facts.error.is_none();
            self.scroll.show(ui, SCROLL_SALT, MOST_WIDTH, |ui, _| {
                if is_loading {
                    page::show_text(ui, "Loading the changelog…", TEXT, look.fg2);
                } else if let Some(reason) = facts.error {
                    let text = format!("Could not load the changelog: {reason}");
                    page::show_text(ui, &text, TEXT, look.failed);
                    ui.add_space(12.0);
                    retry = Button::plain("Try again").show(ui, look).clicked();
                }
            });
            return retry;
        };

        let installed_version = log
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or(facts.version);
        let markdown = log.get("markdown").and_then(Value::as_str).unwrap_or("");
        let is_stale = self.cache.as_ref().is_none_or(|Cache { parsed, .. }| {
            parsed.installed_version != installed_version || parsed.markdown != markdown
        });
        if is_stale {
            self.cache = Some(Cache::new(markdown, installed_version));
        }

        let Self {
            scroll,
            cache,
            chosen,
        } = self;
        let Some(cache) = cache.as_ref() else {
            return false;
        };
        let versions = version_views(cache);
        if versions.is_empty() {
            scroll.show(ui, SCROLL_SALT, MOST_WIDTH, |ui, _| {
                page::show_text(ui, "The changelog is empty.", TEXT, look.fg2);
            });
            return false;
        }
        let chosen_index = resolve_chosen(&versions, chosen.as_deref());
        if chosen.as_deref() != Some(versions[chosen_index].version) {
            *chosen = Some(versions[chosen_index].version.to_owned());
        }
        if ui.available_width() >= WIDE_MIN {
            show_wide(ui, look, scroll, &versions, chosen, chosen_index);
        } else {
            show_narrow(ui, look, scroll, &versions, chosen, chosen_index);
        }
        false
    }
}

struct VersionView<'a> {
    version: &'a str,
    date: Option<&'a str>,
    installed: bool,
    blocks: &'a [Block],
}

struct VersionMeta {
    version: String,
    date: Option<String>,
    installed: bool,
    blocks_start: usize,
    blocks_end: usize,
}

fn version_metas(parsed: &ParsedChangelog) -> Vec<VersionMeta> {
    let starts: Vec<usize> = parsed
        .blocks
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            matches!(block, Block::Heading { level: 2, .. }).then_some(index)
        })
        .collect();
    let mut metas = Vec::with_capacity(starts.len());
    for (number, start) in starts.iter().copied().enumerate() {
        let end = starts
            .get(number + 1)
            .copied()
            .unwrap_or(parsed.blocks.len());
        let Block::Heading {
            inlines, installed, ..
        } = &parsed.blocks[start]
        else {
            continue;
        };
        let text = inline_text(inlines);
        let (version, date) = split_version_date(&text);
        metas.push(VersionMeta {
            version,
            date,
            installed: *installed,
            blocks_start: start + 1,
            blocks_end: end,
        });
    }
    metas
}

fn version_views(cache: &Cache) -> Vec<VersionView<'_>> {
    cache
        .versions
        .iter()
        .map(|meta| VersionView {
            version: &meta.version,
            date: meta.date.as_deref(),
            installed: meta.installed,
            blocks: &cache.parsed.blocks[meta.blocks_start..meta.blocks_end],
        })
        .collect()
}

fn inline_text(inlines: &[Inline]) -> String {
    let mut out = String::new();
    append_inline_text(&mut out, inlines);
    out
}

fn append_inline_text(out: &mut String, inlines: &[Inline]) {
    for inline in inlines {
        match inline {
            Inline::Text(text) => out.push_str(text),
            Inline::Code(code) => out.push_str(code),
            Inline::Strong(inner) => append_inline_text(out, inner),
            Inline::Link { label, url } => {
                if label.is_empty() {
                    out.push_str(url);
                } else {
                    out.push_str(label);
                    if article::is_https_url(url) {
                        out.push_str(" (");
                        out.push_str(url);
                        out.push(')');
                    }
                }
            }
        }
    }
}

fn split_version_date(text: &str) -> (String, Option<String>) {
    let text = text.trim();
    let parts = text
        .strip_suffix(')')
        .and_then(|body| body.rsplit_once('('))
        .filter(|(_, date)| !date.contains(')'));
    let Some((label, date)) = parts else {
        return (text.to_owned(), None);
    };
    let (label, date) = (label.trim(), date.trim());
    let label = if label.is_empty() { text } else { label };
    (
        label.to_owned(),
        (!date.is_empty()).then(|| date.to_owned()),
    )
}

fn resolve_chosen(versions: &[VersionView<'_>], chosen: Option<&str>) -> usize {
    if let Some(key) = chosen
        && let Some(index) = versions.iter().position(|view| view.version == key)
    {
        return index;
    }
    versions.iter().position(|view| view.installed).unwrap_or(0)
}

fn show_wide(
    ui: &mut Ui,
    look: &Look,
    scroll: &mut page::Scroll,
    versions: &[VersionView<'_>],
    chosen: &mut Option<String>,
    mut chosen_index: usize,
) {
    let area = ui.max_rect();
    let versions_rect = Rect::from_min_size(
        pos2(area.left() + f32::from(page::MARGIN.left), area.top()),
        vec2(VERSIONS_WIDTH, area.height()),
    );
    // The keyboard ring reaches two points past a row.
    let scroll_rect = Rect::from_min_max(
        pos2(versions_rect.left() - 2.0, versions_rect.top()),
        pos2(versions_rect.right() + 2.0, versions_rect.bottom()),
    );
    let mut versions_ui = ui.new_child(
        UiBuilder::new()
            .id_salt("new_look_changelog_versions")
            .max_rect(scroll_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    versions_ui.shrink_clip_rect(scroll_rect);
    let picked = ScrollArea::vertical()
        .id_salt("new_look_changelog_versions_scroll")
        .auto_shrink(false)
        .show(&mut versions_ui, |ui| {
            egui::Frame::new()
                .inner_margin(Margin {
                    left: 2,
                    right: 2,
                    ..page::MARGIN
                })
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    show_version_rows(ui, look, versions, chosen_index)
                })
                .inner
        })
        .inner;
    let mut reset_top = false;
    if let Some(index) = picked
        && index != chosen_index
    {
        *chosen = Some(versions[index].version.to_owned());
        chosen_index = index;
        reset_top = true;
    }

    let article_left = area.left() + VERSIONS_WIDTH + VERSIONS_GAP;
    let article_room = area.right() - article_left;
    // The page as a whole is wide, so the article keeps the margins of a wide one even where it is narrow itself.
    let inset = if article_room < page::NARROW_BELOW {
        page::MARGIN - page::NARROW_MARGIN
    } else {
        Margin::ZERO
    };
    let article_rect = Rect::from_min_max(
        pos2(article_left, area.top()) + inset.left_top(),
        pos2(area.right() - inset.rightf(), area.bottom()),
    );
    let mut article_ui = ui.new_child(
        UiBuilder::new()
            .id_salt("new_look_changelog_article")
            .max_rect(article_rect)
            .layout(Layout::top_down(Align::Min)),
    );
    article_ui.shrink_clip_rect(article_rect);
    if reset_top {
        reset_scroll(&article_ui, SCROLL_SALT);
    }
    scroll.show(&mut article_ui, SCROLL_SALT, MOST_WIDTH, |ui, _| {
        article::show(ui, look, &versions[chosen_index]);
    });
    if reset_top {
        reset_scroll(&article_ui, SCROLL_SALT);
        article_ui.ctx().request_repaint();
    }
}

fn show_narrow(
    ui: &mut Ui,
    look: &Look,
    scroll: &mut page::Scroll,
    versions: &[VersionView<'_>],
    chosen: &mut Option<String>,
    mut chosen_index: usize,
) {
    let mut reset_top = false;
    scroll.show(ui, SCROLL_SALT, MOST_WIDTH, |ui, _| {
        let labels: Vec<String> = versions.iter().map(narrow_choice).collect();
        let choices: Vec<&str> = labels.iter().map(String::as_str).collect();
        let width = ui.available_width().min(LIST_MOST_WIDTH);
        if let Some(index) = list(ui, look, "Version", &choices, chosen_index, width) {
            *chosen = Some(versions[index].version.to_owned());
            chosen_index = index;
            reset_top = true;
        }
        ui.add_space(LIST_GAP);
        article::show(ui, look, &versions[chosen_index]);
    });
    if reset_top {
        reset_scroll(ui, SCROLL_SALT);
        ui.ctx().request_repaint();
    }
}

fn show_version_rows(
    ui: &mut Ui,
    look: &Look,
    versions: &[VersionView<'_>],
    chosen_index: usize,
) -> Option<usize> {
    let mut picked = None;
    let mut focus_after = None;
    for (index, view) in versions.iter().enumerate() {
        let height = if view.installed {
            INSTALLED_ROW_HEIGHT
        } else {
            ROW_HEIGHT
        };
        let width = ui.available_width();
        if width <= 1.0 {
            continue;
        }
        let (_, rect) = ui.allocate_space(vec2(width, height));
        let id = version_row_id(ui, index, view.version);
        let response = ui
            .interact(rect, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        let is_chosen = index == chosen_index;
        let name = version_row_name(view);
        response.widget_info(|| {
            WidgetInfo::selected(Role::ListBoxOption, ui.is_enabled(), is_chosen, &name)
        });
        focus_ring(ui, look, &response);
        let plain = if is_chosen {
            look.raised
        } else {
            Color32::TRANSPARENT
        };
        let ground = motion::hover(&response, plain, look.raised);
        if ui.is_rect_visible(rect) {
            paint_version_row(ui.painter(), look, view, rect, is_chosen, ground);
        }
        if response.clicked() {
            response.request_focus();
            picked = Some(index);
        }
        let count = versions.len();
        let target = if let Some(step) = arrow_step(ui, &response) {
            Some((index as isize + step).rem_euclid(count as isize) as usize)
        } else if response.has_focus() && ui.input(|input| input.key_pressed(Key::Home)) {
            Some(0)
        } else if response.has_focus() && ui.input(|input| input.key_pressed(Key::End)) {
            Some(count - 1)
        } else {
            None
        };
        if let Some(target) = target {
            picked = Some(target);
            focus_after = Some(target);
        }
        if response.gained_focus() {
            response.scroll_to_me(None);
        }
    }
    if let Some(target) = focus_after {
        let id = version_row_id(ui, target, versions[target].version);
        ui.memory_mut(|memory| memory.request_focus(id));
    }
    picked
}

fn version_row_id(ui: &Ui, index: usize, version: &str) -> egui::Id {
    ui.make_persistent_id(("new_look_changelog_version", index, version))
}

fn version_row_name(view: &VersionView<'_>) -> String {
    let mut name = match view.date {
        Some(date) => format!("{}, {date}", view.version),
        None => view.version.to_owned(),
    };
    if view.installed {
        name.push_str(", installed");
    }
    name
}

fn narrow_choice(view: &VersionView<'_>) -> String {
    if view.installed {
        format!("{} · Installed", view.version)
    } else {
        view.version.to_owned()
    }
}

fn paint_version_row(
    painter: &egui::Painter,
    look: &Look,
    view: &VersionView<'_>,
    rect: Rect,
    is_chosen: bool,
    ground: Color32,
) {
    painter.rect_filled(rect, CornerRadius::same(ROW_RADIUS), ground);
    if is_chosen {
        page::paint_chosen_mark(painter, look, rect.left(), 3.0, rect);
    }
    let date = view
        .date
        .map(|date| layout(painter, date, MONO, look.fg3, f32::INFINITY, 1));
    let date_width = date.as_ref().map_or(0.0, |date| date.size().x);
    let text_left = rect.left() + ROW_SIDE;
    let right = rect.right() - ROW_SIDE;
    if let Some(date) = date {
        let at = pos2(
            (right - date.size().x).round(),
            (rect.center().y - date.size().y / 2.0).round(),
        );
        paint_text(painter, at, date);
    }
    let gap = if date_width > 0.0 { ROW_TEXT_GAP } else { 0.0 };
    let version_width = (right - date_width - gap - text_left).max(1.0);
    let version = layout(painter, view.version, STRONG, look.fg, version_width, 1);
    if view.installed {
        let block_height = STRONG.line + SMALL.line;
        let top = (rect.top() + (rect.height() - block_height) / 2.0).round();
        paint_text(painter, pos2(text_left, top), version);
        let installed = layout(painter, "Installed", SMALL, look.done, version_width, 1);
        paint_text(painter, pos2(text_left, top + STRONG.line), installed);
    } else {
        let at = pos2(
            text_left,
            (rect.center().y - version.size().y / 2.0).round(),
        );
        paint_text(painter, at, version);
    }
}

fn reset_scroll(ui: &Ui, salt: &str) {
    let id = ui.make_persistent_id(egui::IdSalt::new(salt));
    egui::scroll_area::State::default().store(ui.ctx(), id);
}
