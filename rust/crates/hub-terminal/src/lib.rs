//! A terminal panel for the Harness Hub window: one shell in a pseudo terminal, drawn with egui.
//! The shell belongs to the window's own process. Nothing here is reachable over the network.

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
    Color32, Context, CornerRadius, Event, EventFilter, FontId, Key, MouseWheelUnit, PointerButton,
    Pos2, Rect, Response, RichText, Sense, Stroke, StrokeKind, TextFormat, TextStyle, Ui, Vec2,
    ViewportCommand, pos2, vec2,
};
use screen::{Run, Selection};
use session::Session;

const SCROLLBACK_LINES: usize = 5_000;
const MAX_BYTES_PER_FRAME: usize = 64 * 1024;
/// Programs draw everything again for a new size, so it is only passed on when it stays for a moment.
const RESIZE_SETTLE: Duration = Duration::from_millis(100);
const LINES_PER_WHEEL_STEP: f32 = 3.0;
const ENTER: &str = "Press Enter to start a new one.";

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

/// What programs ask the terminal about itself. Windows waits for such an answer before it starts.
#[derive(Default)]
struct Answers(Vec<u8>);

impl vt100::Callbacks for Answers {
    fn unhandled_csi(
        &mut self,
        screen: &mut vt100::Screen,
        prefix: Option<u8>,
        second_prefix: Option<u8>,
        params: &[&[u16]],
        end: char,
    ) {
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
        self.0.extend(answer.bytes());
    }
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

/// One terminal. Creating it starts nothing: the shell starts when the panel is first shown.
pub struct TerminalPanel {
    parser: vt100::Parser<Answers>,
    shell: Shell,
    folder: String,
    folder_problem: Option<String>,
    paste: Option<keys::Paste>,
    selection: Option<Selection>,
    wheel_lines: f32,
    new_size: Option<((u16, u16), Instant)>,
    is_focused: bool,
}

impl Default for TerminalPanel {
    fn default() -> Self {
        Self::new()
    }
}

fn new_parser((rows, cols): (u16, u16)) -> vt100::Parser<Answers> {
    let rows = NonZeroU16::new(rows).unwrap_or(NonZeroU16::MIN);
    let cols = NonZeroU16::new(cols).unwrap_or(NonZeroU16::MIN);
    vt100::Parser::new_with_callbacks(rows, cols, SCROLLBACK_LINES, Answers::default())
}

impl TerminalPanel {
    pub fn new() -> Self {
        Self {
            parser: new_parser((24, 80)),
            shell: Shell::NotStarted,
            folder: env::home_folder().display().to_string(),
            folder_problem: None,
            paste: None,
            selection: None,
            wheel_lines: 0.0,
            new_size: None,
            is_focused: false,
        }
    }

    /// The terminal takes the keyboard, so the window must not act on its own shortcuts.
    pub fn has_focus(&self) -> bool {
        self.is_focused
    }

    pub fn is_running(&self) -> bool {
        matches!(self.shell, Shell::Running(_))
    }

    /// Ends the shell and the programs that are attached to it.
    pub fn stop(&mut self) {
        if self.is_running() {
            self.end("The shell was stopped.");
        }
    }

    /// Takes over what the shell wrote. The window calls it on every frame, also while another page is
    /// shown, because a program stops when nobody reads its output.
    pub fn read_output(&mut self, ctx: &Context) {
        let Shell::Running(session) = &mut self.shell else {
            return;
        };
        let mut bytes = 0;
        while bytes < MAX_BYTES_PER_FRAME {
            let Some(chunk) = session.read() else { break };
            bytes += chunk.len();
            self.parser.process(&chunk);
        }
        session.write(std::mem::take(&mut self.parser.callbacks_mut().0));
        if bytes >= MAX_BYTES_PER_FRAME {
            ctx.request_repaint();
        } else if let Some(message) = session.ended(ctx) {
            self.end(&message);
        }
    }

    /// Draws the terminal in the space `ui` has left.
    pub fn show(&mut self, ui: &mut Ui, colors: &TerminalColors) {
        let mut take_focus = self.show_toolbar(ui, colors);
        take_focus |= self.show_paste_question(ui, colors);
        let font = TextStyle::Monospace.resolve(ui.style());
        let cell = ui
            .ctx()
            .fonts_mut(|fonts| vec2(fonts.glyph_width(&font, 'M'), fonts.row_height(&font)));
        let area = Area {
            rect: ui.available_rect_before_wrap(),
            cell: cell.max(Vec2::splat(1.0)),
            font,
        };
        let id = ui.scope_id().with("terminal");
        let response = ui.interact(area.rect, id, Sense::click_and_drag());
        ui.advance_cursor_after_rect(area.rect);
        if matches!(self.shell, Shell::NotStarted) {
            self.start(area.size(), ui.ctx());
            take_focus = true;
        }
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
        self.is_focused = response.has_focus();

        self.follow_size(area.size(), ui.ctx());
        self.handle_events(ui, &area, &response);
        self.paint(ui, &area, colors);
        response.widget_info(|| {
            let mut info = egui::WidgetInfo::labeled(egui::Role::Terminal, true, "Terminal");
            info.current_text_value = Some(self.parser.screen().contents());
            info
        });
    }

    fn size(&self) -> (u16, u16) {
        let (rows, cols) = self.parser.screen().size();
        (rows.get(), cols.get())
    }

    fn start(&mut self, size: (u16, u16), ctx: &Context) {
        self.parser = new_parser(size);
        self.paste = None;
        self.selection = None;
        match Session::start(&env::default_shell(PathBuf::from(&self.folder)), size, ctx) {
            Ok(session) => self.shell = Shell::Running(session),
            Err(problem) => self.end(&problem),
        }
    }

    fn end(&mut self, message: &str) {
        self.shell = Shell::Ended;
        // Out of the full-screen view and the mouse mode that a killed program leaves behind.
        let text =
            format!("\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[0m\r\n{message} {ENTER}");
        self.parser.process(text.as_bytes());
    }

    /// Returns whether the terminal should take the keyboard.
    fn show_toolbar(&mut self, ui: &mut Ui, colors: &TerminalColors) -> bool {
        let size = self.size();
        let mut take_focus = false;
        ui.horizontal(|ui| {
            let label = ui.colored_label(colors.muted, "Folder");
            let edit = egui::TextEdit::singleline(&mut self.folder).desired_width(320.0);
            let edit = ui.add(edit).labelled_by(label.id);
            let is_entered = edit.lost_focus() && ui.input(|input| input.key_pressed(Key::Enter));
            let button = ui.button("New terminal");
            if button
                .on_hover_text("Ends this shell and starts one in the folder")
                .clicked()
                || is_entered
            {
                // Not canonicalize: its \\?\ paths do not work in PowerShell.
                match std::path::absolute(self.folder.trim()) {
                    Ok(folder) if folder.is_dir() => {
                        self.folder = folder.display().to_string();
                        self.folder_problem = None;
                        self.start(size, ui.ctx());
                        take_focus = true;
                    }
                    _ => self.folder_problem = Some(format!("{} is not a folder.", self.folder)),
                }
            }
            if ui.button("Clear").clicked() {
                self.parser.screen_mut().clear_scrollback();
                // The shell clears the rest itself, so its own idea of the screen stays right.
                self.type_bytes(b"\x0c".to_vec());
                take_focus = true;
            }
            let state = if self.is_running() {
                "running"
            } else {
                "not running"
            };
            ui.colored_label(colors.muted, state);
        });
        if let Some(problem) = &self.folder_problem {
            ui.colored_label(colors.error, problem);
        }
        take_focus
    }

    fn show_paste_question(&mut self, ui: &mut Ui, colors: &TerminalColors) -> bool {
        let Some(paste) = &self.paste else {
            return false;
        };
        let mut answer = None;
        ui.horizontal(|ui| {
            let question = format!("Paste {} lines? They run at once.", paste.lines);
            ui.colored_label(colors.error, question);
            for (label, choice) in [("Paste", true), ("Cancel", false)] {
                if ui.button(RichText::new(label)).clicked() {
                    answer = Some(choice);
                }
            }
        });
        if let Some(is_wanted) = answer
            && let Some(paste) = self.paste.take()
            && is_wanted
        {
            self.type_bytes(paste.bytes);
        }
        answer.is_some()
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
            }
            Some((wanted, _)) if wanted == size => ctx.request_repaint_after(RESIZE_SETTLE),
            _ => {
                self.new_size = Some((size, Instant::now()));
                ctx.request_repaint_after(RESIZE_SETTLE);
            }
        }
    }

    fn type_bytes(&mut self, bytes: Vec<u8>) {
        if let Shell::Running(session) = &self.shell {
            session.write(bytes);
        }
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

    /// Programs such as editors ask for mouse events. Only the common notation is supported.
    fn reports_mouse(&self) -> bool {
        let screen = self.parser.screen();
        screen.mouse_protocol_mode() != vt100::MouseProtocolMode::None
            && screen.mouse_protocol_encoding() == vt100::MouseProtocolEncoding::Sgr
    }

    fn handle_events(&mut self, ui: &Ui, area: &Area, response: &Response) {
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
                } if response.contains_pointer() => {
                    let lines = self.wheel_lines(*unit, delta.y, area);
                    let pos = ui.input(|input| input.pointer.latest_pos());
                    let cell = area.cell_at(pos.unwrap_or_default(), self.size());
                    self.turn_wheel(lines, cell, *modifiers);
                }
                Event::PointerButton {
                    pos,
                    button,
                    pressed,
                    modifiers,
                } if response.contains_pointer() && self.reports_mouse() && !modifiers.shift => {
                    let button = match button {
                        PointerButton::Primary => 0,
                        PointerButton::Middle => 1,
                        PointerButton::Secondary => 2,
                        _ => continue,
                    };
                    let cell = area.cell_at(*pos, self.size());
                    self.type_bytes(screen::mouse_report(button, cell, *pressed, *modifiers));
                }
                _ if self.is_focused => {
                    is_after_alt_key = self.handle_key(ui.ctx(), &event, is_alt_text);
                }
                _ => {}
            }
        }
        self.select_with_mouse(ui, area, response);
    }

    /// Returns whether this was an Alt key that was sent, so that its text is not sent again.
    fn handle_key(&mut self, ctx: &Context, event: &Event, is_alt_text: bool) -> bool {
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
                    self.start(self.size(), ctx);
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
            let report = screen::mouse_report(if is_up { 64 } else { 65 }, cell, true, modifiers);
            let steps = count.div_ceil(LINES_PER_WHEEL_STEP as usize);
            self.type_bytes(report.repeat(steps));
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
