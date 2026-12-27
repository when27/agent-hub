//! A terminal panel for the Harness Hub window: up to eight shells in pseudo terminals, drawn with
//! egui. The shells belong to the window's own process. Nothing here is reachable over the network.

mod env;
mod keys;
mod screen;
mod session;

use std::num::NonZeroU16;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use egui::output::IMEOutput;
use egui::text::LayoutJob;
use egui::{
    Align2, Button, Color32, Context, CornerRadius, Event, EventFilter, FontId, Key, Modifiers,
    MouseWheelUnit, PointerButton, Pos2, Rect, Response, RichText, Sense, Stroke, StrokeKind,
    TextFormat, TextStyle, Ui, Vec2, ViewportCommand, pos2, vec2,
};
use screen::{MouseAction, MouseEncoding, Run, Selection};
use session::Session;

const DEFAULT_SCROLLBACK_LINES: usize = 5_000;
/// vt100 cells are 32 bytes. 50,000 lines of 200 columns need 320 MB per terminal, and eight would
/// need 2.56 GB. 20,000 lines need 128 MB, so eight stay under about 1 GB.
const SCROLLBACK_CHOICES: [usize; 3] = [1_000, 5_000, 20_000];
const MAX_TABS: usize = 8;
const MAX_TAB_LABEL_WIDTH: f32 = 180.0;
/// The dot, the close button and the gaps between them.
const TAB_CONTROLS_WIDTH: f32 = 52.0;
const MAX_TITLE_CHARS: usize = 40;
/// Enough bytes for 40 of the longest UTF-8 characters, with a cap for hostile titles.
const MAX_TITLE_BYTES: usize = 4096;
const MAX_BYTES_PER_FRAME: usize = 64 * 1024;
/// Programs draw everything again for a new size, so it is only passed on when it stays for a moment.
const RESIZE_SETTLE: Duration = Duration::from_millis(100);
const LINES_PER_WHEEL_STEP: f32 = 3.0;
const ENTER: &str = "Press Enter to start a new one.";
/// vt100 does not handle a soft reset, so its mouse modes have to be turned off explicitly.
const MAX_ANSWER_BYTES: usize = 4096;
const RESET_MOUSE_ENCODING: &[u8] = b"\x1b[?1005l\x1b[?1006l";
const RESET_MOUSE_MODES: &[u8] = b"\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l";

/// The colours the window hands to the panel.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TerminalColors {
    pub background: Color32,
    pub foreground: Color32,
    pub muted: Color32,
    pub accent: Color32,
    pub selection: Color32,
    pub error: Color32,
}

/// What a tab says, for a window that draws the tabs in its own style.
pub struct TabFacts<'a> {
    pub id: u64,
    pub name: &'a str,
    pub is_active: bool,
    pub has_new_output: bool,
}

/// What the user did with the tabs.
pub enum TabAction {
    /// Shows the tab at this place.
    Select(usize),
    /// Closes the tab with this id.
    Close(u64),
}

/// Draws the tabs and returns what the user did with them.
pub type DrawTabs<'a> = &'a dyn Fn(&mut Ui, &[TabFacts<'_>]) -> Option<TabAction>;

/// What programs ask the terminal about itself, the urxvt mouse mode vt100 does not know, and the
/// title the program sets.
#[derive(Default)]
struct Callbacks {
    answers: Vec<u8>,
    /// Whether mouse reports use the urxvt encoding. The one that the program chooses last counts.
    is_urxvt: bool,
    /// The program has just chosen it, so vt100 has to forget the one from before.
    is_urxvt_new: bool,
    title: Option<String>,
}

impl vt100::Callbacks for Callbacks {
    fn unhandled_csi(
        &mut self,
        screen: &mut vt100::Screen,
        prefix: Option<u8>,
        second_prefix: Option<u8>,
        params: &[&[u16]],
        end: char,
    ) {
        if (prefix, second_prefix) == (Some(b'?'), None)
            && matches!(end, 'h' | 'l')
            && params.iter().any(|param| param.first() == Some(&1015))
        {
            let mut encodings = params.iter().filter_map(|param| param.first());
            let last = encodings.rfind(|number| matches!(number, 1005 | 1006 | 1015));
            self.is_urxvt = false;
            self.is_urxvt_new = end == 'h' && last == Some(&1015);
            return;
        }
        let number = params.first().and_then(|param| param.first()).copied();
        let answer = match (prefix, second_prefix, number.unwrap_or(0), end) {
            (None, None, 5, 'n') => "\x1b[0n".to_owned(),
            (None, None, 6, 'n') => {
                let (row, col) = screen.cursor_position();
                format!("\x1b[{};{}R", row + 1, col + 1)
            }
            (None, None, 0, 'c') => "\x1b[?1;2c".to_owned(),
            (Some(b'>'), None, 0, 'c') => "\x1b[>0;10;1c".to_owned(),
            _ => return,
        };
        // A program that only asks and never reads must not fill the memory.
        if self.answers.len() + answer.len() <= MAX_ANSWER_BYTES {
            self.answers.extend(answer.bytes());
        }
    }

    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = clean_title(title);
    }

    fn unhandled_osc(&mut self, _: &mut vt100::Screen, params: &[&[u8]]) {
        let Some((&kind, rest)) = params.split_first() else {
            return;
        };
        if kind != &b"0"[..] && kind != &b"2"[..] {
            return;
        }
        let mut title = rest.join(&b';');
        title.truncate(MAX_TITLE_BYTES);
        self.title = clean_title(&title);
    }
}

fn is_bidi_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// A title for the tab alone: no control characters, bidi controls or line breaks, at most 40
/// characters.
fn clean_title(title: &[u8]) -> Option<String> {
    let cleaned: String = String::from_utf8_lossy(title)
        .chars()
        .filter(|ch| {
            !ch.is_control() && !is_bidi_control(*ch) && !matches!(ch, '\u{2028}' | '\u{2029}')
        })
        .take(MAX_TITLE_CHARS)
        .collect();
    (!cleaned.is_empty()).then_some(cleaned)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Found {
    FullReset,
    SoftReset,
    /// The end of a sequence that sets or resets private modes, such as the mouse encoding.
    Modes,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum ScanState {
    #[default]
    Ground,
    Escape,
    Csi,
    CsiBang,
    CsiPrivate,
}

/// Finds resets and private modes in the output stream, also when they are cut across two reads.
#[derive(Default)]
struct Scanner {
    state: ScanState,
}

impl Scanner {
    fn feed(&mut self, byte: u8) -> Option<Found> {
        match (self.state, byte) {
            (_, 0x1b) => self.state = ScanState::Escape,
            (ScanState::Escape, b'c') => {
                self.state = ScanState::Ground;
                return Some(Found::FullReset);
            }
            (ScanState::Escape, b'[') => self.state = ScanState::Csi,
            (ScanState::Csi, b'!') => self.state = ScanState::CsiBang,
            (ScanState::CsiBang, b'p') => {
                self.state = ScanState::Ground;
                return Some(Found::SoftReset);
            }
            (ScanState::Csi, b'?') => self.state = ScanState::CsiPrivate,
            (ScanState::CsiPrivate, b'0'..=b'9' | b';' | b':') => {}
            (ScanState::CsiPrivate, b'h' | b'l') => {
                self.state = ScanState::Ground;
                return Some(Found::Modes);
            }
            _ => self.state = ScanState::Ground,
        }
        None
    }
}

fn reset_mouse_modes(parser: &mut vt100::Parser<Callbacks>) {
    parser.callbacks_mut().is_urxvt = false;
    parser.process(RESET_MOUSE_MODES);
}

fn follow_mouse_encoding(parser: &mut vt100::Parser<Callbacks>) {
    if std::mem::take(&mut parser.callbacks_mut().is_urxvt_new) {
        parser.process(RESET_MOUSE_ENCODING);
        parser.callbacks_mut().is_urxvt = true;
    } else if parser.screen().mouse_protocol_encoding() != vt100::MouseProtocolEncoding::Default {
        parser.callbacks_mut().is_urxvt = false;
    }
}

/// Passes `bytes` to the parser and keeps the mouse modes right that it does not know. Returns whether there was a reset.
fn process_bytes(
    parser: &mut vt100::Parser<Callbacks>,
    scanner: &mut Scanner,
    bytes: &[u8],
) -> bool {
    let mut start = 0;
    let mut had_reset = false;
    for (index, &byte) in bytes.iter().enumerate() {
        if let Some(found) = scanner.feed(byte) {
            parser.process(&bytes[start..=index]);
            start = index + 1;
            if found == Found::Modes {
                follow_mouse_encoding(parser);
            } else {
                reset_mouse_modes(parser);
                had_reset = true;
            }
        }
    }
    if start < bytes.len() {
        parser.process(&bytes[start..]);
    }
    had_reset
}

fn is_typing(event: &Event) -> bool {
    matches!(
        event,
        Event::Key { .. }
            | Event::Text(_)
            | Event::Paste(_)
            | Event::Ime(_)
            | Event::Copy
            | Event::Cut
    )
}

/// The key that pressed a button of the panel must not reach the shell as well: Enter would run what was just pasted.
fn ignore_typing(ui: &Ui) {
    ui.input_mut(|input| input.events.retain(|event| !is_typing(event)));
}

enum TabShortcut {
    Previous,
    Next,
    New,
    Close,
}

fn tab_shortcut(event: &Event) -> Option<TabShortcut> {
    let Event::Key {
        key,
        pressed: true,
        modifiers,
        ..
    } = event
    else {
        return None;
    };
    match key {
        _ if !modifiers.ctrl || modifiers.alt => None,
        Key::Tab if modifiers.shift => Some(TabShortcut::Previous),
        Key::Tab => Some(TabShortcut::Next),
        Key::T if modifiers.shift => Some(TabShortcut::New),
        Key::W if modifiers.shift => Some(TabShortcut::Close),
        _ => None,
    }
}

/// Takes everything typed up to the last tab shortcut out of `events`.
fn take_until_shortcut(events: &mut Vec<Event>) -> Vec<Event> {
    let Some(last) = events
        .iter()
        .rposition(|event| tab_shortcut(event).is_some())
    else {
        return Vec::new();
    };
    let later = events.split_off(last + 1);
    let (typed, other) = std::mem::take(events).into_iter().partition(is_typing);
    *events = other;
    events.extend(later);
    typed
}

enum Shell {
    NotStarted,
    Running(Session),
    Ended,
}

/// Where the cells are in the window.
struct Area {
    rect: Rect,
    cell: Vec2,
    font: FontId,
}

impl Area {
    fn size(&self) -> (u16, u16) {
        let count = self.rect.size() / self.cell;
        (
            (count.y as u16).clamp(2, 300),
            (count.x as u16).clamp(10, 600),
        )
    }

    /// The cell (row, column) at a place, or the nearest one.
    fn cell_at(&self, pos: Pos2, (rows, cols): (u16, u16)) -> (u16, u16) {
        let count = (pos - self.rect.min) / self.cell;
        (
            (count.y as u16).min(rows - 1),
            (count.x as u16).min(cols - 1),
        )
    }

    fn cells(&self, row: u16, col: u16, count: u16) -> Rect {
        let offset = vec2(f32::from(col), f32::from(row)) * self.cell;
        Rect::from_min_size(
            self.rect.min + offset,
            vec2(f32::from(count), 1.0) * self.cell,
        )
    }
}

/// One shell with its screen and scrollback. Creating it starts nothing: the shell starts when the
/// tab is first shown.
struct Terminal {
    parser: vt100::Parser<Callbacks>,
    shell: Shell,
    paste: Option<keys::Paste>,
    selection: Option<Selection>,
    wheel_lines: f32,
    new_size: Option<((u16, u16), Instant)>,
    is_focused: bool,
    scanner: Scanner,
    scrollback_capacity: usize,
    last_motion_cell: Option<(u16, u16)>,
    /// The buttons that the program knows are down, the newest last.
    held_buttons: Vec<u8>,
    /// Where the program last heard of the mouse.
    held_at: (u16, u16),
    /// The primary button went down in this terminal, so dragging selects its text.
    can_select: bool,
}

struct Tab {
    id: u64,
    terminal: Terminal,
    default_name: String,
    has_new_output: bool,
}

impl Tab {
    fn display_name(&self) -> &str {
        self.terminal.title().unwrap_or(self.default_name.as_str())
    }
}

/// One or more terminals. Creating the panel starts nothing: the first shell starts when the panel
/// is first shown.
pub struct TerminalPanel {
    tabs: Vec<Tab>,
    active: usize,
    next_id: u64,
    next_number: usize,
    scrollback_lines: usize,
    folder: String,
    folder_problem: Option<String>,
    pending_close: Option<u64>,
    start_focus: bool,
    start_focused: bool,
    first_read: usize,
    /// Tests that add tabs through the UI keep their shells from starting real programs.
    #[cfg(test)]
    no_start: bool,
}

impl Default for TerminalPanel {
    fn default() -> Self {
        Self::new()
    }
}

fn new_parser((rows, cols): (u16, u16), scrollback: usize) -> vt100::Parser<Callbacks> {
    let rows = NonZeroU16::new(rows).unwrap_or(NonZeroU16::MIN);
    let cols = NonZeroU16::new(cols).unwrap_or(NonZeroU16::MIN);
    vt100::Parser::new_with_callbacks(rows, cols, scrollback, Callbacks::default())
}

fn scrollback_label(lines: usize) -> String {
    match lines {
        1_000 => "1,000 lines".to_owned(),
        5_000 => "5,000 lines".to_owned(),
        20_000 => "20,000 lines".to_owned(),
        _ => format!("{lines} lines"),
    }
}

impl TerminalPanel {
    pub fn new() -> Self {
        let mut panel = Self {
            tabs: Vec::new(),
            active: 0,
            next_id: 1,
            next_number: 1,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
            folder: env::home_folder().display().to_string(),
            folder_problem: None,
            pending_close: None,
            start_focus: false,
            start_focused: false,
            first_read: 0,
            #[cfg(test)]
            no_start: false,
        };
        let _ = panel.add_tab((24, 80));
        panel
    }

    /// The terminal takes the keyboard, so the window must not act on its own shortcuts.
    pub fn has_focus(&self) -> bool {
        if self.tabs.is_empty() {
            self.start_focused
        } else {
            self.tabs
                .get(self.active)
                .is_some_and(|tab| tab.terminal.is_focused)
        }
    }

    pub fn is_running(&self) -> bool {
        self.tabs.iter().any(|tab| tab.terminal.is_running())
    }

    /// Ends every shell and the programs that are attached to them.
    pub fn stop(&mut self) {
        for tab in &mut self.tabs {
            tab.terminal.stop();
        }
        self.pending_close = None;
    }

    /// Takes over what the shells wrote. The window calls it on every frame, also while another page
    /// is shown, because a program stops when nobody reads its output.
    pub fn read_output(&mut self, ctx: &Context) {
        let count = self.tabs.len();
        let mut budget = MAX_BYTES_PER_FRAME;
        // Another tab is first every time, so one that prints without end leaves room for the others.
        self.first_read = self.first_read.wrapping_add(1);
        for offset in 0..count {
            if budget == 0 {
                break; // the tab that used it up asks for the next frame
            }
            let index = (self.first_read + offset) % count;
            let tab = &mut self.tabs[index];
            if tab.terminal.read_output(ctx, &mut budget) {
                tab.has_new_output = index != self.active;
            }
        }
    }

    fn size(&self) -> (u16, u16) {
        self.tabs
            .get(self.active)
            .map_or((24, 80), |tab| tab.terminal.size())
    }

    fn add_tab(&mut self, size: (u16, u16)) -> Option<u64> {
        if self.tabs.len() >= MAX_TABS {
            return None;
        }
        let id = self.next_id;
        self.next_id += 1;
        let number = self.next_number;
        self.next_number += 1;
        let default_name = format!("{} {number}", env::shell_name());
        self.tabs.push(Tab {
            id,
            terminal: Terminal::new(size, self.scrollback_lines),
            default_name,
            has_new_output: false,
        });
        self.select_tab(self.tabs.len() - 1);
        Some(id)
    }

    fn new_terminal(&mut self, size: (u16, u16)) -> bool {
        if self.tabs.len() >= MAX_TABS {
            return false;
        }
        match std::path::absolute(self.folder.trim()) {
            Ok(folder) if folder.is_dir() => {
                self.folder = folder.display().to_string();
                self.folder_problem = None;
                self.add_tab(size).is_some()
            }
            _ => {
                self.folder_problem = Some(format!("{} is not a folder.", self.folder));
                false
            }
        }
    }

    fn active_tab_id(&self) -> Option<u64> {
        self.tabs.get(self.active).map(|tab| tab.id)
    }

    fn start_if_needed(&mut self, index: usize, size: (u16, u16), ctx: &Context) -> bool {
        if index >= self.tabs.len() || !matches!(self.tabs[index].terminal.shell, Shell::NotStarted)
        {
            return false;
        }
        #[cfg(test)]
        {
            if self.no_start {
                return false;
            }
        }
        let folder = self.folder.clone();
        self.tabs[index].terminal.start(&folder, size, ctx);
        true
    }

    fn select_tab(&mut self, index: usize) -> bool {
        if index >= self.tabs.len() {
            return false;
        }
        if index != self.active {
            if let Some(tab) = self.tabs.get_mut(self.active) {
                tab.terminal.leave();
            }
            self.active = index;
        }
        self.tabs[index].has_new_output = false;
        true
    }

    fn cycle_tab(&mut self, forward: bool) -> bool {
        let count = self.tabs.len();
        if count < 2 {
            return false;
        }
        let next = if forward {
            (self.active + 1) % count
        } else {
            (self.active + count - 1) % count
        };
        self.select_tab(next)
    }

    fn request_close(&mut self, id: u64) -> bool {
        let Some(index) = self.tabs.iter().position(|tab| tab.id == id) else {
            return false;
        };
        if self.tabs[index].terminal.is_running() {
            self.pending_close = Some(id);
            false
        } else {
            self.close_tab(index)
        }
    }

    fn close_tab(&mut self, index: usize) -> bool {
        if index >= self.tabs.len() {
            return false;
        }
        let was_active = index == self.active;
        self.tabs.remove(index);
        self.pending_close = None;
        if self.tabs.is_empty() {
            self.active = 0;
            self.start_focus = true;
            self.start_focused = false;
        } else {
            if index < self.active {
                self.active -= 1;
            } else if was_active {
                self.active = self.active.min(self.tabs.len() - 1);
            }
            let active = &mut self.tabs[self.active];
            active.has_new_output = false;
            if was_active {
                active.terminal.is_focused = false;
            }
        }
        was_active
    }

    fn clear_active(&mut self) {
        if let Some(tab) = self.tabs.get_mut(self.active) {
            tab.terminal.clear();
        }
    }

    /// Runs the tab shortcuts of this frame. What was typed between them goes to the tab that was shown then.
    fn handle_tab_shortcuts(&mut self, ui: &Ui) -> bool {
        let events = ui.input_mut(|input| take_until_shortcut(&mut input.events));
        let active = self.tabs.get(self.active);
        let has_keyboard = active.is_some_and(|tab| tab.terminal.is_focused);
        let mut is_after_alt_key = false;
        let mut take_focus = false;
        for event in events {
            let is_alt_text = std::mem::take(&mut is_after_alt_key);
            let Some(shortcut) = tab_shortcut(&event) else {
                if has_keyboard && let Some(tab) = self.tabs.get_mut(self.active) {
                    is_after_alt_key =
                        tab.terminal
                            .handle_key(ui.ctx(), &event, is_alt_text, &self.folder);
                }
                continue;
            };
            if self.pending_close.is_some() {
                continue; // it must not reach the shell either, and Ctrl+Shift+W comes again while it is held
            }
            take_focus |= match shortcut {
                TabShortcut::Previous => self.cycle_tab(false),
                TabShortcut::Next => self.cycle_tab(true),
                TabShortcut::New => self.new_terminal(self.size()),
                TabShortcut::Close => self
                    .active_tab_id()
                    .is_some_and(|id| self.request_close(id)),
            };
        }
        take_focus
    }

    /// Draws the terminal in the space `ui` has left.
    pub fn show(&mut self, ui: &mut Ui, colors: &TerminalColors) {
        self.show_with(ui, colors, &|ui, tabs| draw_tabs(ui, colors, tabs));
    }

    /// [`show`](Self::show) with other tabs.
    pub fn show_with(&mut self, ui: &mut Ui, colors: &TerminalColors, draw: DrawTabs<'_>) {
        let mut take_focus = self.show_toolbar(ui, colors);
        take_focus |= self.show_paste_question(ui, colors);
        take_focus |= self.show_tabs(ui, draw);
        if take_focus {
            ignore_typing(ui);
        }
        take_focus |= self.handle_tab_shortcuts(ui);
        if self.show_close_question(ui, colors) {
            ignore_typing(ui);
            take_focus = true;
        }
        let font = TextStyle::Monospace.resolve(ui.style());
        let cell = ui
            .ctx()
            .fonts_mut(|fonts| vec2(fonts.glyph_width(&font, 'M'), fonts.row_height(&font)));
        let area = Area {
            rect: ui.available_rect_before_wrap(),
            cell: cell.max(Vec2::splat(1.0)),
            font,
        };
        if self.tabs.is_empty() {
            self.show_start_view(ui, &area, colors, take_focus);
            return;
        }
        let index = self.active.min(self.tabs.len() - 1);
        self.active = index;
        let id = ui.scope_id().with("terminal");
        let response = ui.interact(area.rect, id, Sense::click_and_drag());
        ui.advance_cursor_after_rect(area.rect);
        let size = area.size();
        take_focus |= self.start_if_needed(index, size, ui.ctx());
        if take_focus || response.is_pointer_button_down_on() {
            response.request_focus();
        }
        let keep_keys = EventFilter {
            tab: true,
            horizontal_arrows: true,
            vertical_arrows: true,
            escape: true,
        };
        ui.memory_mut(|memory| memory.set_focus_lock_filter(id, keep_keys));
        let folder = self.folder.as_str();
        let terminal = &mut self.tabs[index].terminal;
        terminal.is_focused = response.has_focus();
        terminal.follow_size(size, ui.ctx());
        terminal.handle_events(ui, &area, &response, folder);
        terminal.paint(ui, &area, colors);
        let contents = terminal.parser.screen().contents();
        response.widget_info(|| {
            let mut info = egui::WidgetInfo::labeled(egui::Role::Terminal, true, "Terminal");
            info.current_text_value = Some(contents.clone());
            info
        });
    }

    fn show_start_view(
        &mut self,
        ui: &mut Ui,
        area: &Area,
        colors: &TerminalColors,
        take_focus: bool,
    ) {
        let id = ui.scope_id().with("terminal_start");
        let response = ui.interact(area.rect, id, Sense::click());
        ui.advance_cursor_after_rect(area.rect);
        if self.start_focus || take_focus || response.is_pointer_button_down_on() {
            response.request_focus();
            self.start_focus = false;
        }
        self.start_focused = response.has_focus();
        let font = TextStyle::Body.resolve(ui.style());
        {
            let painter = ui.painter_at(area.rect);
            painter.rect_filled(area.rect, CornerRadius::ZERO, colors.background);
            painter.text(
                area.rect.center(),
                Align2::CENTER_CENTER,
                ENTER,
                font,
                colors.muted,
            );
        }
        if response.has_focus() && ui.input(|input| input.key_pressed(Key::Enter)) {
            let size = area.size();
            if self.add_tab(size).is_some() {
                let index = self.active;
                self.start_if_needed(index, size, ui.ctx());
                self.start_focused = false;
                let terminal = ui.scope_id().with("terminal");
                ui.memory_mut(|memory| memory.request_focus(terminal));
                ui.ctx().request_repaint();
            }
        }
    }

    /// Returns whether the terminal should take the keyboard.
    fn show_toolbar(&mut self, ui: &mut Ui, colors: &TerminalColors) -> bool {
        let size = self.size();
        let mut take_focus = false;
        let mut new_terminal = false;
        let mut clear = false;
        let mut scrollback_changed = false;
        let has_tabs = !self.tabs.is_empty();
        let can_add = self.tabs.len() < MAX_TABS;
        let state = if self
            .tabs
            .get(self.active)
            .is_some_and(|tab| tab.terminal.is_running())
        {
            "running"
        } else {
            "not running"
        };
        {
            let folder = &mut self.folder;
            let folder_problem = &mut self.folder_problem;
            let scrollback_lines = &mut self.scrollback_lines;
            ui.horizontal_wrapped(|ui| {
                let label = ui.colored_label(colors.muted, "Folder");
                let edit = ui
                    .add(egui::TextEdit::singleline(folder).desired_width(320.0))
                    .labelled_by(label.id);
                let is_entered =
                    edit.lost_focus() && ui.input(|input| input.key_pressed(Key::Enter));
                let add = ui
                    .add_enabled(can_add, Button::new("New terminal"))
                    .on_hover_text(if can_add {
                        "Starts another shell in the folder"
                    } else {
                        "At most 8 terminals"
                    });
                if add.clicked() || is_entered {
                    // Not canonicalize: its \\?\ paths do not work in PowerShell.
                    match std::path::absolute(folder.trim()) {
                        Ok(path) if path.is_dir() => {
                            *folder = path.display().to_string();
                            *folder_problem = None;
                            new_terminal = true;
                        }
                        _ => {
                            *folder_problem = Some(format!("{} is not a folder.", folder.as_str()));
                        }
                    }
                }
                if ui.add_enabled(has_tabs, Button::new("Clear")).clicked() {
                    clear = true;
                }
                let label = ui.colored_label(colors.muted, "Scrollback");
                let list = egui::ComboBox::from_id_salt("terminal-scrollback")
                    .width(96.0)
                    .selected_text(scrollback_label(*scrollback_lines))
                    .show_ui(ui, |ui| {
                        for lines in SCROLLBACK_CHOICES {
                            if ui
                                .selectable_label(
                                    *scrollback_lines == lines,
                                    scrollback_label(lines),
                                )
                                .clicked()
                            {
                                *scrollback_lines = lines;
                                scrollback_changed = true;
                            }
                        }
                    });
                list.response.labelled_by(label.id);
                ui.colored_label(colors.muted, state);
            });
        }
        if new_terminal {
            take_focus |= self.new_terminal(size);
        }
        if clear {
            self.clear_active();
            take_focus = true;
        }
        if scrollback_changed {
            take_focus = true;
        }
        if let Some(problem) = &self.folder_problem {
            ui.colored_label(colors.error, problem);
        }
        take_focus
    }

    fn show_paste_question(&mut self, ui: &mut Ui, colors: &TerminalColors) -> bool {
        let Some(tab) = self.tabs.get_mut(self.active) else {
            return false;
        };
        let Some(lines) = tab.terminal.paste.as_ref().map(|paste| paste.lines) else {
            return false;
        };
        let mut answer = None;
        ui.horizontal(|ui| {
            let question = format!("Paste {lines} lines? They run at once.");
            ui.colored_label(colors.error, question);
            for (label, choice) in [("Paste", true), ("Cancel", false)] {
                if ui.button(RichText::new(label)).clicked() {
                    answer = Some(choice);
                }
            }
        });
        if let Some(is_wanted) = answer
            && let Some(paste) = tab.terminal.paste.take()
            && is_wanted
        {
            tab.terminal.type_bytes(paste.bytes);
        }
        answer.is_some()
    }

    fn show_close_question(&mut self, ui: &mut Ui, colors: &TerminalColors) -> bool {
        let Some(id) = self.pending_close else {
            return false;
        };
        let Some(index) = self.tabs.iter().position(|tab| tab.id == id) else {
            self.pending_close = None;
            return false;
        };
        if !self.tabs[index].terminal.is_running() {
            self.pending_close = None;
            return self.close_tab(index);
        }
        let name = self.tabs[index].display_name().to_owned();
        let mut answer = None;
        ui.horizontal(|ui| {
            let question = format!("Close {name}? Its programs end.");
            ui.colored_label(colors.error, question);
            for (label, choice) in [("Close", true), ("Cancel", false)] {
                if ui.button(RichText::new(label)).clicked() {
                    answer = Some(choice);
                }
            }
        });
        if let Some(is_wanted) = answer {
            self.pending_close = None;
            if is_wanted {
                self.close_tab(index);
            }
            return true;
        }
        false
    }

    fn show_tabs(&mut self, ui: &mut Ui, draw: DrawTabs<'_>) -> bool {
        let tabs = self.tabs.iter().enumerate().map(|(index, tab)| TabFacts {
            id: tab.id,
            name: tab.display_name(),
            is_active: index == self.active,
            has_new_output: tab.has_new_output,
        });
        match draw(ui, &tabs.collect::<Vec<_>>()) {
            Some(TabAction::Select(index)) => {
                self.select_tab(index) && ui.input(|input| input.pointer.any_click())
            }
            Some(TabAction::Close(id)) => self.request_close(id),
            None => false,
        }
    }
}

/// The tabs in the style of egui's own buttons.
fn draw_tabs(ui: &mut Ui, colors: &TerminalColors, tabs: &[TabFacts<'_>]) -> Option<TabAction> {
    let mut action = None;
    ui.horizontal_wrapped(|ui| {
        for (index, tab) in tabs.iter().enumerate() {
            let show_dot = tab.has_new_output && !tab.is_active;
            // A tab is drawn as one piece, so egui does not move it to the next row by itself.
            let font = TextStyle::Button.resolve(ui.style());
            let text = ui
                .painter()
                .layout_no_wrap(tab.name.to_owned(), font, Color32::WHITE);
            let label_width =
                (text.size().x + 2.0 * ui.spacing().button_padding.x).min(MAX_TAB_LABEL_WIDTH);
            if ui.available_size_before_wrap().x < label_width + TAB_CONTROLS_WIDTH {
                ui.end_row();
            }
            ui.push_id(tab.id, |ui| {
                ui.horizontal(|ui| {
                    let (dot, _) = ui.allocate_exact_size(vec2(8.0, 14.0), Sense::hover());
                    if show_dot {
                        ui.painter().circle_filled(dot.center(), 2.5, colors.accent);
                    }
                    let height = ui.spacing().interact_size.y;
                    let label = ui
                        .add_sized(
                            vec2(label_width, height),
                            Button::selectable(tab.is_active, tab.name).truncate(),
                        )
                        .on_hover_text(tab.name);
                    if label.clicked() {
                        action = Some(TabAction::Select(index));
                    }
                    if label.middle_clicked() {
                        action = Some(TabAction::Close(tab.id));
                    }
                    let close = ui
                        .add(Button::new("x").small())
                        .on_hover_text("Close terminal");
                    if close.clicked() || close.middle_clicked() {
                        action = Some(TabAction::Close(tab.id));
                    }
                });
            });
        }
    });
    action
}

impl Terminal {
    fn new(size: (u16, u16), scrollback_capacity: usize) -> Self {
        Self {
            parser: new_parser(size, scrollback_capacity),
            shell: Shell::NotStarted,
            paste: None,
            selection: None,
            wheel_lines: 0.0,
            new_size: None,
            is_focused: false,
            scanner: Scanner::default(),
            scrollback_capacity,
            last_motion_cell: None,
            held_buttons: Vec::new(),
            held_at: (0, 0),
            can_select: false,
        }
    }

    fn is_running(&self) -> bool {
        matches!(self.shell, Shell::Running(_))
    }

    fn size(&self) -> (u16, u16) {
        let (rows, cols) = self.parser.screen().size();
        (rows.get(), cols.get())
    }

    fn title(&self) -> Option<&str> {
        self.parser.callbacks().title.as_deref()
    }

    fn process(&mut self, bytes: &[u8]) {
        if process_bytes(&mut self.parser, &mut self.scanner, bytes) {
            self.held_buttons.clear();
            self.last_motion_cell = None;
        }
    }

    fn start(&mut self, folder: &str, size: (u16, u16), ctx: &Context) {
        self.parser = new_parser(size, self.scrollback_capacity);
        self.paste = None;
        self.selection = None;
        self.wheel_lines = 0.0;
        self.new_size = None;
        self.scanner = Scanner::default();
        self.last_motion_cell = None;
        self.held_buttons.clear();
        match Session::start(&env::default_shell(PathBuf::from(folder)), size, ctx) {
            Ok(session) => self.shell = Shell::Running(session),
            Err(problem) => self.end(&problem),
        }
    }

    /// Another tab is shown from now on. A program must not wait for the end of a drag that it never sees.
    fn leave(&mut self) {
        self.release_buttons();
        self.is_focused = false;
        self.last_motion_cell = None;
        self.can_select = false;
    }

    fn stop(&mut self) {
        if self.is_running() {
            self.end("The shell was stopped.");
        }
    }

    fn end(&mut self, message: &str) {
        self.shell = Shell::Ended;
        self.paste = None;
        self.held_buttons.clear();
        self.last_motion_cell = None;
        // Out of the full-screen view and the mouse mode that a killed program leaves behind.
        reset_mouse_modes(&mut self.parser);
        let text = format!("\x1b[?1049l\x1b[0m\r\n{message} {ENTER}");
        self.process(text.as_bytes());
    }

    /// Takes over what the shell wrote, about `budget` bytes at most, and lowers it by that.
    fn read_output(&mut self, ctx: &Context, budget: &mut usize) -> bool {
        let Shell::Running(session) = &mut self.shell else {
            return false;
        };
        let mut has_output = false;
        while *budget > 0 {
            let Some(chunk) = session.read() else { break };
            has_output = true;
            *budget = budget.saturating_sub(chunk.len());
            if process_bytes(&mut self.parser, &mut self.scanner, &chunk) {
                self.held_buttons.clear();
                self.last_motion_cell = None;
            }
        }
        let answers = std::mem::take(&mut self.parser.callbacks_mut().answers);
        session.write(answers);
        if *budget > 0
            && let Some(message) = session.ended(ctx)
        {
            self.end(&message);
            has_output = true;
        }
        if has_output {
            ctx.request_repaint();
        }
        has_output
    }

    fn clear(&mut self) {
        self.parser.screen_mut().clear_scrollback();
        // The shell clears the rest itself, so its own idea of the screen stays right.
        self.type_bytes(b"\x0c".to_vec());
    }

    fn follow_size(&mut self, size: (u16, u16), ctx: &Context) {
        if size == self.size() {
            self.new_size = None;
            return;
        }
        match self.new_size {
            Some((wanted, since)) if wanted == size && since.elapsed() >= RESIZE_SETTLE => {
                let rows = NonZeroU16::new(size.0).unwrap_or(NonZeroU16::MIN);
                let cols = NonZeroU16::new(size.1).unwrap_or(NonZeroU16::MIN);
                self.parser.set_size(rows, cols);
                if let Shell::Running(session) = &self.shell {
                    session.resize(size);
                }
                self.selection = None;
                self.last_motion_cell = None;
            }
            Some((wanted, _)) if wanted == size => ctx.request_repaint_after(RESIZE_SETTLE),
            _ => {
                self.new_size = Some((size, Instant::now()));
                ctx.request_repaint_after(RESIZE_SETTLE);
            }
        }
    }

    fn send(&self, bytes: Vec<u8>) {
        if let Shell::Running(session) = &self.shell {
            session.write(bytes);
        }
    }

    /// Sends what the user typed, and shows the place where it appears.
    fn type_bytes(&mut self, bytes: Vec<u8>) {
        self.send(bytes);
        self.parser.screen_mut().set_scrollback(0);
        self.selection = None;
    }

    fn copy_selection(&mut self, ctx: &Context) -> bool {
        let Some(selection) = self.selection.take() else {
            return false;
        };
        ctx.copy_text(screen::selection_text(self.parser.screen(), &selection));
        true
    }

    fn scroll(&mut self, lines: i32) {
        let screen = self.parser.screen_mut();
        let rows = screen.scrollback().saturating_add_signed(lines as isize);
        screen.set_scrollback(rows);
        self.selection = None;
    }

    fn mouse_mode(&self) -> vt100::MouseProtocolMode {
        self.parser.screen().mouse_protocol_mode()
    }

    fn mouse_encoding(&self) -> MouseEncoding {
        if self.parser.callbacks().is_urxvt {
            return MouseEncoding::Urxvt;
        }
        match self.parser.screen().mouse_protocol_encoding() {
            vt100::MouseProtocolEncoding::Sgr => MouseEncoding::Sgr,
            vt100::MouseProtocolEncoding::Utf8 => MouseEncoding::Utf8,
            vt100::MouseProtocolEncoding::Default => MouseEncoding::X10,
        }
    }

    fn reports_mouse(&self) -> bool {
        self.mouse_mode() != vt100::MouseProtocolMode::None
    }

    fn handle_events(&mut self, ui: &Ui, area: &Area, response: &Response, folder: &str) {
        let size = self.size();
        let is_over = response.contains_pointer();
        let mut is_after_alt_key = false;
        for event in ui.input(|input| input.events.clone()) {
            // Alt+B comes as a key and on some systems also as the text "b".
            let is_alt_text = std::mem::take(&mut is_after_alt_key);
            match &event {
                Event::MouseWheel {
                    unit,
                    delta,
                    modifiers,
                    ..
                } if is_over => {
                    let lines = self.wheel_lines(*unit, delta.y, area);
                    let pos = ui.input(|input| input.pointer.latest_pos());
                    let cell = area.cell_at(pos.unwrap_or_default(), size);
                    self.turn_wheel(lines, cell, *modifiers);
                }
                Event::PointerMoved(pos) => {
                    self.handle_motion(*pos, size, area, ui, is_over && area.rect.contains(*pos));
                }
                Event::PointerButton {
                    pos,
                    button,
                    pressed,
                    modifiers,
                } => {
                    let is_over = is_over && area.rect.contains(*pos);
                    self.handle_button(*pos, *button, *pressed, *modifiers, size, area, is_over);
                }
                Event::WindowFocused(false) => self.release_buttons(),
                _ if self.is_focused => {
                    is_after_alt_key = self.handle_key(ui.ctx(), &event, is_alt_text, folder);
                }
                _ => {}
            }
        }
        if !is_over {
            self.last_motion_cell = None;
        }
        if !ui.input(|input| input.pointer.any_down()) {
            self.release_buttons(); // one can come up where the terminal does not see it
        }
        self.select_with_mouse(ui, area, response);
    }

    fn handle_motion(&mut self, pos: Pos2, size: (u16, u16), area: &Area, ui: &Ui, is_over: bool) {
        if !is_over || !self.reports_mouse() {
            return;
        }
        let modifiers = ui.input(|input| input.modifiers);
        if modifiers.shift {
            return;
        }
        let button = match self.mouse_mode() {
            vt100::MouseProtocolMode::AnyMotion => self.held_buttons.last().copied().unwrap_or(3),
            vt100::MouseProtocolMode::ButtonMotion => match self.held_buttons.last() {
                Some(button) => *button,
                None => return,
            },
            _ => return,
        };
        let cell = area.cell_at(pos, size);
        if self.last_motion_cell == Some(cell) {
            return;
        }
        if let Some(bytes) = self.mouse_report(button, cell, MouseAction::Motion, modifiers) {
            self.last_motion_cell = Some(cell);
            self.held_at = cell;
            self.send(bytes);
        }
    }

    fn mouse_report(
        &self,
        button: u8,
        cell: (u16, u16),
        action: MouseAction,
        modifiers: Modifiers,
    ) -> Option<Vec<u8>> {
        screen::mouse_report(self.mouse_encoding(), button, cell, action, modifiers)
    }

    fn handle_button(
        &mut self,
        pos: Pos2,
        button: PointerButton,
        pressed: bool,
        modifiers: Modifiers,
        size: (u16, u16),
        area: &Area,
        is_over: bool,
    ) {
        let code = match button {
            PointerButton::Primary => 0u8,
            PointerButton::Middle => 1u8,
            PointerButton::Secondary => 2u8,
            _ => return,
        };
        let cell = area.cell_at(pos, size);
        if !pressed {
            // Also outside the terminal and with Shift, because the program knows that the button is down.
            self.release_button(code, cell, modifiers);
            return;
        }
        if code == 0 {
            self.can_select = is_over;
        }
        if !is_over || !self.reports_mouse() || modifiers.shift {
            return;
        }
        let Some(bytes) = self.mouse_report(code, cell, MouseAction::Press, modifiers) else {
            return;
        };
        if self.mouse_mode() != vt100::MouseProtocolMode::Press {
            self.held_buttons.retain(|held| *held != code);
            self.held_buttons.push(code);
        }
        self.held_at = cell;
        self.last_motion_cell = Some(cell);
        self.type_bytes(bytes);
    }

    /// Tells the program that a button is up, if it knows that it was down.
    fn release_button(&mut self, code: u8, cell: (u16, u16), modifiers: Modifiers) {
        let Some(index) = self.held_buttons.iter().position(|held| *held == code) else {
            return;
        };
        self.held_buttons.remove(index);
        self.last_motion_cell = Some(cell);
        if !self.reports_mouse() {
            return;
        }
        let report = |cell| self.mouse_report(code, cell, MouseAction::Release, modifiers);
        // The old encoding ends at column 223. The program still has to hear of it.
        if let Some(bytes) = report(cell).or_else(|| report(self.held_at)) {
            self.send(bytes);
        }
    }

    /// Releases every button where the program last heard of the mouse.
    fn release_buttons(&mut self) {
        while let Some(code) = self.held_buttons.last().copied() {
            self.release_button(code, self.held_at, Modifiers::NONE);
        }
    }

    /// Returns whether this was an Alt key that was sent, so that its text is not sent again.
    fn handle_key(
        &mut self,
        ctx: &Context,
        event: &Event,
        is_alt_text: bool,
        folder: &str,
    ) -> bool {
        let is_mac = cfg!(target_os = "macos");
        if let Event::Key {
            key,
            pressed: true,
            modifiers,
            ..
        } = event
        {
            let page = i32::from(self.size().0) - 1;
            match key {
                Key::C if modifiers.ctrl && modifiers.shift => {
                    self.copy_selection(ctx);
                    return false;
                }
                Key::V if modifiers.ctrl && modifiers.shift => {
                    ctx.send_viewport_cmd(ViewportCommand::RequestPaste);
                    return false;
                }
                Key::PageUp if modifiers.shift => {
                    self.scroll(page);
                    return false;
                }
                Key::PageDown if modifiers.shift => {
                    self.scroll(-page);
                    return false;
                }
                Key::Enter if !self.is_running() => {
                    self.start(folder, self.size(), ctx);
                    return false;
                }
                _ => {}
            }
        }
        match event {
            // egui turns Ctrl+C and Ctrl+X into these. Without a selection they are meant for the program.
            Event::Copy if self.copy_selection(ctx) || is_mac => {}
            Event::Copy => self.type_bytes(b"\x03".to_vec()),
            Event::Cut if is_mac => {}
            Event::Cut => self.type_bytes(b"\x18".to_vec()),
            Event::Paste(text) => {
                let paste = keys::prepare_paste(text, self.parser.screen().bracketed_paste());
                if paste.needs_confirm {
                    self.paste = Some(paste);
                } else {
                    self.type_bytes(paste.bytes);
                }
            }
            Event::Text(_) if is_alt_text => {}
            _ => {
                let application_cursor = self.parser.screen().application_cursor();
                if let Some(bytes) = keys::translate_event(event, application_cursor) {
                    self.type_bytes(bytes);
                    return matches!(event, Event::Key { modifiers, .. } if modifiers.alt);
                }
            }
        }
        false
    }

    /// Whole lines to scroll. Parts of a line from a touchpad are kept for the next event.
    fn wheel_lines(&mut self, unit: MouseWheelUnit, delta: f32, area: &Area) -> i32 {
        self.wheel_lines += match unit {
            MouseWheelUnit::Line => delta * LINES_PER_WHEEL_STEP,
            MouseWheelUnit::Page => delta * f32::from(self.size().0),
            MouseWheelUnit::Point => delta / area.cell.y,
        };
        let lines = self.wheel_lines.trunc();
        self.wheel_lines -= lines;
        (lines as i32).clamp(-100, 100)
    }

    fn turn_wheel(&mut self, lines: i32, cell: (u16, u16), modifiers: egui::Modifiers) {
        let count = lines.unsigned_abs() as usize;
        let is_up = lines > 0;
        if count == 0 {
            return;
        }
        if self.reports_mouse() {
            let button = if is_up { 64 } else { 65 };
            if let Some(report) = screen::mouse_report(
                self.mouse_encoding(),
                button,
                cell,
                MouseAction::Press,
                modifiers,
            ) {
                let steps = count.div_ceil(LINES_PER_WHEEL_STEP as usize);
                self.type_bytes(report.repeat(steps));
            }
        } else if self.parser.screen().alternate_screen() {
            // Full-screen programs have no scrollback; arrow keys move in most of them.
            let arrow = match (is_up, self.parser.screen().application_cursor()) {
                (true, true) => b"\x1bOA",
                (true, false) => b"\x1b[A",
                (false, true) => b"\x1bOB",
                (false, false) => b"\x1b[B",
            };
            self.type_bytes(arrow.repeat(count));
        } else {
            self.scroll(lines);
        }
    }

    fn select_with_mouse(&mut self, ui: &Ui, area: &Area, response: &Response) {
        let size = self.size();
        let (origin, has_shift) =
            ui.input(|input| (input.pointer.press_origin(), input.modifiers.shift));
        // Shift selects text although the program wants the mouse for itself.
        if self.reports_mouse() && !has_shift {
            return;
        }
        let Some(pos) = response.interact_pointer_pos() else {
            return;
        };
        let head = area.cell_at(pos, size);
        if response.dragged_by(PointerButton::Primary) {
            if !self.can_select {
                return; // it began in another tab
            }
            let anchor = area.cell_at(origin.unwrap_or(pos), size);
            self.selection = Some(Selection { anchor, head });
        } else if response.triple_clicked() {
            let (anchor, head) = ((head.0, 0), (head.0, size.1 - 1));
            self.selection = Some(Selection { anchor, head });
        } else if response.double_clicked() {
            let (first, last) = screen::word_bounds(self.parser.screen(), head.0, head.1);
            let (anchor, head) = ((head.0, first), (head.0, last));
            self.selection = Some(Selection { anchor, head });
        } else if response.clicked() {
            self.selection = None;
        }
    }

    fn paint(&self, ui: &Ui, area: &Area, colors: &TerminalColors) {
        let screen = self.parser.screen();
        let (rows, cols) = self.size();
        let painter = ui.painter_at(area.rect);
        painter.rect_filled(area.rect, CornerRadius::ZERO, colors.background);
        for row in 0..rows {
            let runs = screen::build_runs(screen, row, colors);
            for run in runs.iter().filter(|run| run.style.bg != colors.background) {
                let cells = area.cells(row, run.start_col, run.cols);
                painter.rect_filled(cells, CornerRadius::ZERO, run.style.bg);
            }
            let selected = self
                .selection
                .and_then(|selection| selection.cols(row, cols));
            if let Some((first, last)) = selected {
                let cells = area.cells(row, first, last.saturating_sub(first) + 1);
                painter.rect_filled(cells, CornerRadius::ZERO, colors.selection);
            }
            for run in &runs {
                paint_text(
                    &painter,
                    area.cells(row, run.start_col, run.cols),
                    run,
                    area,
                );
            }
        }
        if screen.hide_cursor() || screen.scrollback() > 0 || !self.is_running() {
            return;
        }
        let (row, col) = screen.cursor_position();
        // After the last column the cursor waits there for the next line.
        let cursor = area.cells(row, col.min(cols - 1), 1);
        if self.is_focused {
            painter.rect_filled(
                cursor,
                CornerRadius::ZERO,
                colors.accent.gamma_multiply(0.6),
            );
            ui.output_mut(|output| {
                output.ime = Some(IMEOutput {
                    purpose: egui::IMEPurpose::Terminal,
                    rect: area.rect,
                    cursor_rect: cursor,
                    should_interrupt_composition: false,
                });
            });
        } else {
            let line = Stroke::new(1.0, colors.accent);
            painter.rect_stroke(cursor, CornerRadius::ZERO, line, StrokeKind::Inside);
        }
    }
}

fn paint_text(painter: &egui::Painter, cells: Rect, run: &Run, area: &Area) {
    let style = run.style;
    if run.text.trim().is_empty() && !style.underline {
        return;
    }
    let mut format = TextFormat::simple(area.font.clone(), style.fg);
    format.italics = style.italic;
    if style.underline {
        format.underline = Stroke::new(1.0, style.fg);
    }
    let galley = painter.layout_job(LayoutJob::single_section(run.text.clone(), format));
    if style.bold {
        // The window's font has no bold version.
        let step = 1.0 / painter.ctx().pixels_per_point();
        painter.galley(
            pos2(cells.min.x + step, cells.min.y),
            galley.clone(),
            style.fg,
        );
    }
    painter.galley(cells.min, galley, style.fg);
}

#[cfg(test)]
mod tests;
