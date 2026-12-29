//! The Skills page: every skill like a file in a folder, an editor for its text, and how often each one was used. New
//! skills come from dropped Markdown files or an empty page. The browser has the same sizes in `page/new-look/library.css`.

pub mod desk;
pub mod model;
#[cfg(test)]
pub(super) mod tests;

use super::controls::{Button, Field, text_box};
use super::library::model::Span;
use super::library::{Asked as ListAsked, BoardAsked, BoardFacts, Library, List, Side, show_board};
use super::page::{HEAD_GAP, show_head, show_lead, show_notice, show_text, speak};
use super::theme::{LEAD_TITLE, Look, MEDIUM, SMALL, TEXT, layout};
use super::{icon, paint_text};
use desk::{Call, Desk};
use eframe::egui::{
    Align2, Context, Key, KeyboardShortcut, Modifiers, Rect, Shape, Stroke, Ui, pos2, vec2,
};
use model::{DESCRIPTION_MOST, Draft, Dropped, SkillFile, Skills, TEXT_LIMIT, short_name};
use std::io::Read;
use std::path::PathBuf;

const SAVE: KeyboardShortcut = KeyboardShortcut::new(Modifiers::COMMAND, Key::S);
const HUB_LEAD: &str = "It comes with Agent Hub. What you change stays when Agent Hub updates.";
const NEW_LEAD: &str = "Saved skills go into My skills, and every agent can load them.";
const DROP_TEXT: &str = "Drop Markdown files here to add them to My skills";

const EDITOR_WIDTH: f32 = 980.0;
const FIELD_GAP: f32 = 14.0;
const LABEL_GAP: f32 = 5.0;
const TEXT_LEAST_HEIGHT: f32 = 220.0;
const PROBLEM_GAP: f32 = 8.0;

const DROP_EDGE: f32 = 12.0;
const DROP_ICON: f32 = 26.0;
const DROP_GAP: f32 = 12.0;

#[derive(Default)]
pub(super) struct Page {
    library: Library,
    span: Span,
}

/// What the page wants after a frame.
#[derive(Debug, Default)]
pub(crate) struct Asked {
    /// The list and the numbers should be read again.
    pub refresh: bool,
    pub calls: Vec<Call>,
    /// What to tell the user, or "".
    pub note: String,
}

/// What was clicked in the editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Press {
    Save,
    Undo,
    Remove,
}

impl Page {
    pub fn show(&mut self, ui: &mut Ui, look: &Look, desk: &mut Desk, now_ms: f64) -> Asked {
        let area = ui.max_rect();
        let mut asked = Asked {
            note: take_dropped_files(ui.ctx(), desk),
            ..Asked::default()
        };
        if ui.input_mut(|input| input.consume_shortcut(&SAVE)) {
            asked.calls.extend(desk.save());
        }

        let folders = desk.list.data.as_ref().map_or_else(Vec::new, |data| {
            data.folders(&desk.drafts, &self.library.query)
        });
        let note = match &desk.list.error {
            Some(error) => format!("Could not list the skills: {error}"),
            None if desk.list.data.is_none() => "Reading your skills…".to_owned(),
            None => String::new(),
        };
        let open = desk.open.clone();
        let list = List {
            name: "Skills",
            hint: "Find a skill",
            folders: &folders,
            open: open.as_deref(),
            note: &note,
            is_error: desk.list.error.is_some(),
            add: Some("New skill"),
            first: ("Leader board", icon::TROPHY),
        };
        let span = &mut self.span;
        let mut from_board = None;
        let mut press = None;
        let from_list = self.library.show(ui, look, &list, |ui, side| {
            let problem = desk.problem();
            let Some(data) = desk.list.data.take() else {
                return;
            };
            let draft = desk.draft_mut();
            let file = draft.as_ref().and_then(|draft| data.find(&draft.key));
            match draft {
                Some(draft) if draft.is_new || file.is_some() => {
                    let editor = Editor {
                        data: &data,
                        file,
                        problem: &problem,
                        now_ms,
                    };
                    press = editor.show(ui, look, side, draft);
                }
                _ => {
                    let facts = BoardFacts {
                        what: "skill",
                        since: data.uses.since,
                        uses: &data.uses.skills,
                        names: &data.names(),
                        now_ms,
                    };
                    from_board = show_board(ui, look, side, &facts, span);
                }
            }
            desk.list.data = Some(data);
        });

        if from_list.is_some() || from_board.is_some() || press.is_some() {
            ui.ctx().request_repaint();
        }
        // The editor first: a click in the list opens another text.
        asked.calls.extend(match press {
            Some(Press::Save) => desk.save(),
            Some(Press::Undo) => desk.undo(),
            Some(Press::Remove) => desk.remove(),
            None => None,
        });
        asked.calls.extend(match from_list {
            Some(ListAsked::Open(key)) => desk.open(Some(&key)),
            Some(ListAsked::Back) => desk.open(None),
            Some(ListAsked::Retry) => {
                asked.refresh = true;
                None
            }
            Some(ListAsked::Add) => {
                desk.add_draft(Dropped::default());
                None
            }
            None => None,
        });
        asked.calls.extend(match from_board {
            Some(BoardAsked::Open(name)) => {
                let files = desk.list.data.iter().flat_map(|data| &data.files);
                let key = files
                    .filter(|file| file.name == name)
                    .map(|file| file.key.clone())
                    .next();
                desk.open(Some(&key.unwrap_or_default()))
            }
            Some(BoardAsked::Refresh) => {
                asked.refresh = true;
                None
            }
            None => None,
        });
        if ui.input(|input| !input.raw.hovered_files.is_empty()) {
            paint_drop_hint(ui, look, area);
        }
        asked
    }
}

/// Reads the files that were just dropped on the window. Returns what to tell the user, or "".
fn take_dropped_files(ctx: &Context, desk: &mut Desk) -> String {
    let dropped = ctx.input_mut(|input| std::mem::take(&mut input.raw.dropped_files));
    if dropped.is_empty() {
        return String::new();
    }
    let paths: Vec<PathBuf> = dropped.iter().map(|file| file.path().into()).collect();
    let files: Vec<(String, u64)> = paths
        .iter()
        .map(|path| {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            let size = path.metadata().map_or(0, |about| about.len());
            (name.into_owned(), size)
        })
        .collect();
    desk.take_files(&files, |index| {
        let path = &paths[index];
        if !path.metadata()?.is_file() {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        let mut bytes = Vec::new();
        let file = std::fs::File::open(path)?;
        file.take(TEXT_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > TEXT_LIMIT {
            return Err(std::io::ErrorKind::FileTooLarge.into()); // it grew just now
        }
        Ok(bytes)
    })
}

/// While files are dragged over the page.
fn paint_drop_hint(ui: &Ui, look: &Look, area: Rect) {
    let place = area.shrink(DROP_EDGE);
    let painter = ui.painter();
    painter.rect_filled(place, 10, look.frame);
    let edge = Stroke::new(2.0, look.accent_line);
    let place = place.shrink(1.0);
    let corners = [
        place.left_top(),
        place.right_top(),
        place.right_bottom(),
        place.left_bottom(),
        place.left_top(),
    ];
    painter.extend(Shape::dashed_line(&corners, edge, 6.0, 4.0));
    let room = place.width() - DROP_ICON - 3.0 * DROP_GAP;
    let words = layout(painter, DROP_TEXT, LEAD_TITLE, look.fg, room, 3);
    let size = vec2(DROP_ICON + DROP_GAP + words.size().x, words.size().y);
    let whole = Align2::CENTER_CENTER.align_size_within_rect(size, place);
    let center = whole.left_center() + vec2(DROP_ICON / 2.0, 0.0);
    icon::FILE.paint(painter, center.round(), DROP_ICON, look.accent_line);
    let left = whole.left() + DROP_ICON + DROP_GAP;
    paint_text(painter, pos2(left, whole.top()).round(), words);
}

/// The text of one skill.
struct Editor<'a> {
    data: &'a Skills,
    /// None for a new one.
    file: Option<&'a SkillFile>,
    problem: &'a str,
    now_ms: f64,
}

impl Editor<'_> {
    fn show(&self, ui: &mut Ui, look: &Look, side: &Side, draft: &mut Draft) -> Option<Press> {
        ui.set_max_width(ui.available_width().min(EDITOR_WIDTH));
        let group = self.data.group_of(&draft.key);
        let locked = group.map_or("", |group| group.locked.as_str());
        let is_fixed = !locked.is_empty() || draft.is_busy || draft.is_loading;
        let press = self.show_head(ui, look, draft, is_fixed);
        match self.file {
            Some(file) => {
                show_lead(ui, look, &file.facts(&self.data.uses, self.now_ms));
                if file.group == "hub" {
                    show_lead(ui, look, HUB_LEAD);
                }
            }
            None => show_lead(ui, look, NEW_LEAD),
        }
        if !locked.is_empty() {
            show_notice(ui, look, icon::STOPPED, locked);
        }
        ui.push_id(draft.key.clone(), |ui| {
            self.show_fields(ui, look, side, draft, is_fixed);
        });
        press
    }

    fn show_head(
        &self,
        ui: &mut Ui,
        look: &Look,
        draft: &mut Draft,
        is_fixed: bool,
    ) -> Option<Press> {
        let title = self
            .file
            .map_or_else(|| "New skill".to_owned(), |file| short_name(&file.key));
        let has_changes = draft.is_unsaved();
        let can_remove = self.file.is_some_and(|file| file.can_remove);
        let remove = if draft.is_removing {
            Button::warning("Remove for good?")
        } else {
            Button::quiet("Remove")
        };
        let remove = remove.with_icon(icon::TRASH).staying("remove");
        let undo = Button::quiet(if draft.is_new {
            "Throw away"
        } else {
            "Undo changes"
        });
        let undo = undo.with_icon(icon::RESET);
        let save = Button::main("Save").with_icon(icon::CHECK);
        let mut width = save.size(ui).x;
        if can_remove {
            width += remove.size(ui).x + HEAD_GAP;
        }
        if has_changes {
            width += undo.size(ui).x + HEAD_GAP;
        }
        let mut press = None;
        show_head(ui, look, &title, width, |ui| {
            if can_remove {
                let response = ui
                    .add_enabled_ui(!is_fixed, |ui| remove.show(ui, look))
                    .inner;
                if response.clicked() {
                    press = Some(Press::Remove);
                } else if response.lost_focus() || response.clicked_elsewhere() {
                    draft.is_removing = false;
                }
            }
            if has_changes {
                let undo = ui.add_enabled_ui(!draft.is_busy, |ui| undo.show(ui, look));
                if undo.inner.clicked() {
                    press = Some(Press::Undo);
                }
            }
            let can_save = has_changes && !is_fixed && self.problem.is_empty();
            let save = ui.add_enabled_ui(can_save, |ui| save.show(ui, look));
            if save.inner.clicked() {
                press = Some(Press::Save);
            }
        });
        press
    }

    fn show_fields(
        &self,
        ui: &mut Ui,
        look: &Look,
        side: &Side,
        draft: &mut Draft,
        is_fixed: bool,
    ) {
        let mut is_changed = false;
        if draft.is_new {
            let hint = match draft.name.as_str() {
                "" => String::new(),
                name => format!("Agents load it as my-{name}"),
            };
            show_label(ui, look, "Name", &hint);
            let field = Field::new("Name", &mut draft.name).hint("release-notes");
            if field.fixed(is_fixed).show(ui, look).changed() {
                draft.has_description = !model::is_topic_name(&draft.name);
                is_changed = true;
            }
        }
        if draft.has_description {
            let length = draft.description_length();
            let hint = format!("{length} of {DESCRIPTION_MOST} characters");
            show_label(ui, look, "When to use it", &hint);
            let field = Field::new("When to use it", &mut draft.description)
                .hint("Use before writing release notes.")
                .fixed(is_fixed);
            is_changed |= field.show(ui, look).changed();
        }
        ui.add_space(FIELD_GAP);
        let below = PROBLEM_GAP + TEXT.line;
        let height = (side.bottom - below - ui.cursor().top()).max(TEXT_LEAST_HEIGHT);
        let (_, place) = ui.allocate_space(vec2(ui.available_width(), height));
        let name = "Text of the skill, in Markdown";
        let text = &mut draft.text;
        is_changed |= text_box(ui, look, name, &draft.key, text, is_fixed, place).changed();
        if is_changed {
            draft.error.clear();
        }
        ui.add_space(PROBLEM_GAP);
        if !draft.error.is_empty() {
            show_text(ui, &draft.error, TEXT, look.failed);
        } else if draft.is_unsaved() && !self.problem.is_empty() {
            show_text(ui, self.problem, TEXT, look.fg3);
        }
    }
}

/// The words above a field, with a quieter line at the right end.
fn show_label(ui: &mut Ui, look: &Look, text: &str, hint: &str) {
    ui.add_space(FIELD_GAP);
    let width = ui.available_width();
    let (_, place) = ui.allocate_space(vec2(width, MEDIUM.line));
    let painter = ui.painter();
    let label = layout(painter, text, MEDIUM, look.fg2, width, 1);
    let room = width - label.size().x - 12.0;
    let words = layout(painter, hint, SMALL, look.fg3, room, 1);
    let at = place.max - words.size();
    paint_text(painter, place.min.round(), label);
    paint_text(painter, at.round(), words.clone());
    if !hint.is_empty() {
        speak(ui, Rect::from_min_max(at, place.max), hint);
    }
    ui.add_space(LABEL_GAP);
}
