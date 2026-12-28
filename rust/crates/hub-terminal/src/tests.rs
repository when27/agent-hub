use super::*;
use egui::{Modifiers, RawInput};
use session::FakeShell;
use std::collections::HashMap;

const COLORS: TerminalColors = TerminalColors {
    background: Color32::BLACK,
    foreground: Color32::WHITE,
    muted: Color32::GRAY,
    accent: Color32::BLUE,
    selection: Color32::DARK_BLUE,
    error: Color32::RED,
};

/// The panel in a window without a real shell.
struct Fixture {
    ctx: Context,
    panel: TerminalPanel,
    shells: HashMap<u64, FakeShell>,
    time: f64,
}

impl Fixture {
    fn new() -> Self {
        let mut panel = TerminalPanel::new();
        panel.no_start = true;
        let mut shells = HashMap::new();
        let id = panel.tabs[0].id;
        let (session, shell) = Session::fake();
        panel.tabs[0].terminal.shell = Shell::Running(session);
        shells.insert(id, shell);
        let mut fixture = Self {
            ctx: Context::default(),
            panel,
            shells,
            time: 0.0,
        };
        // The first frame lays out, the next ones click into the terminal and give the size time to settle.
        fixture.frame(vec![]);
        fixture.click(pos2(300.0, 300.0));
        std::thread::sleep(RESIZE_SETTLE);
        fixture.frame(vec![]);
        fixture.frame(vec![]);
        assert!(fixture.panel.has_focus());
        fixture
    }

    fn frame(&mut self, events: Vec<Event>) -> egui::FullOutput {
        self.frame_with(events, Modifiers::NONE, vec2(800.0, 600.0))
    }

    fn frame_with(
        &mut self,
        events: Vec<Event>,
        modifiers: Modifiers,
        size: Vec2,
    ) -> egui::FullOutput {
        let mut all = Vec::with_capacity(events.len() + 1);
        all.push(Event::ModifiersChanged(modifiers));
        all.extend(events);
        let input = RawInput {
            screen_rect: Some(Rect::from_min_size(Pos2::ZERO, size)),
            time: Some(self.time),
            events: all,
            ..Default::default()
        };
        self.time += 0.1;
        let mut output = self.ctx.run_ui(input, |ui| {
            self.panel.read_output(ui.ctx());
            self.panel.show(ui, &COLORS, &draw_tabs);
        });
        // Nothing draws the textures here, and egui wants that said.
        output.textures_delta.clear();
        output
    }

    fn active_id(&self) -> u64 {
        self.panel.tabs[self.panel.active].id
    }

    fn active_shell(&self) -> &FakeShell {
        self.shells
            .get(&self.active_id())
            .expect("the active tab has a fake shell")
    }

    fn typed_bytes(&self) -> Vec<u8> {
        self.active_shell().typed.try_iter().flatten().collect()
    }

    fn typed(&self) -> String {
        String::from_utf8(self.typed_bytes()).unwrap()
    }

    fn send_to(&self, id: u64, bytes: Vec<u8>) {
        self.shells
            .get(&id)
            .expect("the tab has a fake shell")
            .printed
            .send(bytes)
            .unwrap();
    }

    fn print(&mut self, text: &str) {
        let id = self.active_id();
        self.send_to(id, text.as_bytes().to_vec());
        self.frame(vec![]);
    }

    fn read_output(&mut self) {
        let ctx = self.ctx.clone();
        self.panel.read_output(&ctx);
    }

    fn click_at(&mut self, pos: Pos2, button: PointerButton) {
        self.frame(vec![Event::PointerMoved(pos)]);
        let event = |pressed| Event::PointerButton {
            pos,
            button,
            pressed,
            modifiers: Modifiers::NONE,
        };
        self.frame(vec![event(true)]);
        self.frame(vec![event(false)]);
    }

    fn click(&mut self, pos: Pos2) {
        self.click_at(pos, PointerButton::Primary);
    }

    fn text_rects(&mut self, exact: &str) -> Vec<Rect> {
        let output = self.frame(vec![]);
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        positions
            .into_iter()
            .filter(|(text, _)| text == exact)
            .map(|(_, rect)| rect)
            .collect()
    }

    fn find_text_rect(&mut self, exact: &str) -> Rect {
        self.text_rects(exact)
            .into_iter()
            .next()
            .unwrap_or_else(|| panic!("missing text {exact:?}"))
    }

    fn click_text(&mut self, exact: &str) {
        let pos = self.find_text_rect(exact).center();
        self.click(pos);
    }

    fn click_close_for(&mut self, title: &str) {
        let output = self.frame(vec![]);
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        let label = positions
            .iter()
            .filter(|(text, _)| text == title)
            .map(|(_, rect)| *rect)
            .next()
            .unwrap_or_else(|| panic!("missing tab {title:?}"));
        let close = positions
            .iter()
            .filter(|(text, rect)| {
                text == "x"
                    && (rect.top() - label.top()).abs() < 10.0
                    && rect.left() >= label.right() - 1.0
            })
            .map(|(_, rect)| *rect)
            .min_by(|a, b| a.left().partial_cmp(&b.left()).unwrap())
            .unwrap_or_else(|| panic!("missing close button for {title:?}"));
        self.click(close.center());
    }

    fn add_fake_tab(&mut self, running: bool) -> u64 {
        let id = self.panel.add_tab((24, 80)).expect("free tab");
        let tab = self.panel.tabs.last_mut().expect("added tab");
        if running {
            let (session, shell) = Session::fake();
            tab.terminal.shell = Shell::Running(session);
            self.shells.insert(id, shell);
        } else {
            tab.terminal.shell = Shell::Ended;
        }
        id
    }

    #[cfg(not(target_os = "macos"))]
    fn select_first_cells(&mut self, count: u16) {
        self.panel.tabs[self.panel.active].terminal.selection = Some(Selection {
            anchor: (0, 0),
            head: (0, count - 1),
        });
    }

    fn terminal_origin(&mut self, marker: &str) -> (Pos2, f32) {
        let output = self.frame(vec![]);
        let mut found = None;
        for clipped in &output.shapes {
            find_text_run(&clipped.shape, marker, &mut found);
        }
        let (pos, text, size) = found.unwrap_or_else(|| panic!("missing {marker:?}"));
        let columns = text.chars().count().max(1) as f32;
        (pos, size.x / columns)
    }
}

/// The tabs as plain buttons. The window draws its own, which have tests there.
fn draw_tabs(ui: &mut Ui, tabs: &[TabFacts<'_>]) -> Option<TabAction> {
    let mut action = None;
    ui.horizontal_wrapped(|ui| {
        for (index, tab) in tabs.iter().enumerate() {
            let label = ui.button(tab.name);
            let close = ui.button("x");
            if label.clicked() {
                action = Some(TabAction::Select(index));
            }
            if close.clicked() || label.middle_clicked() {
                action = Some(TabAction::Close(tab.id));
            }
        }
    });
    action
}

fn cell_at(origin: Pos2, width: f32, col: u16) -> Pos2 {
    origin + vec2((f32::from(col) + 0.5) * width, 4.0)
}

fn key(key: Key, modifiers: Modifiers) -> Event {
    Event::Key {
        key,
        physical_key: None,
        pressed: true,
        repeat: false,
        modifiers,
    }
}

fn pointer_button(pos: Pos2, button: PointerButton, pressed: bool, modifiers: Modifiers) -> Event {
    Event::PointerButton {
        pos,
        button,
        pressed,
        modifiers,
    }
}

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, Rect)>) {
    match shape {
        egui::Shape::Text(text) => out.push((
            text.galley.text().to_owned(),
            text.galley.rect.translate(text.pos.to_vec2()),
        )),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

fn find_text_run(shape: &egui::Shape, marker: &str, out: &mut Option<(Pos2, String, Vec2)>) {
    if out.is_some() {
        return;
    }
    match shape {
        egui::Shape::Text(text) if text.galley.text().starts_with(marker) => {
            *out = Some((text.pos, text.galley.text().to_owned(), text.galley.size()));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                find_text_run(shape, marker, out);
            }
        }
        _ => {}
    }
}

fn copied(output: &egui::FullOutput) -> Option<&str> {
    output.platform_output.commands.iter().find_map(|command| {
        if let egui::OutputCommand::CopyText(text) = command {
            Some(text.as_str())
        } else {
            None
        }
    })
}

#[test]
fn typed_text_and_keys_reach_the_shell_in_order() {
    let mut terminal = Fixture::new();
    terminal.frame(vec![
        Event::Text("ls ą".into()),
        key(Key::Tab, Modifiers::NONE),
        key(Key::Escape, Modifiers::NONE),
        key(Key::Enter, Modifiers::NONE),
    ]);
    assert_eq!(terminal.typed(), "ls ą\t\x1b\r");
    assert!(
        terminal.panel.has_focus(),
        "Tab and Escape stay in the terminal"
    );
    terminal.frame(vec![Event::Text("x".into())]);
    assert_eq!(terminal.typed(), "x");
}

#[test]
fn an_alt_key_is_sent_once_although_its_text_follows() {
    let mut terminal = Fixture::new();
    terminal.frame(vec![
        key(Key::B, Modifiers::ALT),
        Event::Text("b".into()),
        Event::Text("b".into()),
    ]);
    let expected = if cfg!(target_os = "macos") {
        "bb"
    } else {
        "\x1bbb"
    };
    assert_eq!(terminal.typed(), expected);
}

#[test]
#[cfg(not(target_os = "macos"))]
fn control_c_copies_a_selection_and_otherwise_interrupts_the_program() {
    let mut terminal = Fixture::new();
    terminal.print("hello world");
    terminal.select_first_cells(5);
    let output = terminal.frame(vec![Event::Copy]);
    assert_eq!(copied(&output), Some("hello"));
    assert_eq!(terminal.typed(), "");
    let output = terminal.frame(vec![Event::Copy, Event::Cut]);
    assert_eq!(copied(&output), None);
    assert_eq!(terminal.typed(), "\x03\x18");
    // Ctrl+Shift+C only ever copies.
    let shift_c = key(Key::C, Modifiers::CTRL | Modifiers::SHIFT);
    terminal.frame(vec![shift_c.clone()]);
    assert_eq!(terminal.typed(), "");
    terminal.select_first_cells(2);
    assert_eq!(copied(&terminal.frame(vec![shift_c])), Some("he"));
}

#[test]
fn several_pasted_lines_wait_for_the_answer() {
    let mut terminal = Fixture::new();
    terminal.frame(vec![Event::Paste("one".into())]);
    assert_eq!(terminal.typed(), "one");
    terminal.frame(vec![Event::Paste("one\ntwo".into())]);
    terminal.frame(vec![]);
    assert_eq!(terminal.typed(), "");
    let active = terminal.panel.active;
    assert_eq!(
        terminal.panel.tabs[active]
            .terminal
            .paste
            .as_ref()
            .map(|paste| paste.lines),
        Some(2)
    );
    terminal.panel.tabs[active].terminal.paste = None;
    terminal.print("\x1b[?2004h");
    terminal.frame(vec![Event::Paste("one\ntwo".into())]);
    assert_eq!(terminal.typed(), "\x1b[200~one\rtwo\x1b[201~");
}

#[test]
fn questions_of_a_program_are_answered() {
    let mut terminal = Fixture::new();
    terminal.print("ab\x1b[6n\x1b[5n\x1b[c\x1b[>c");
    assert_eq!(terminal.typed(), "\x1b[1;3R\x1b[0n\x1b[?1;2c\x1b[>0;10;1c");
}

#[test]
fn a_hidden_terminal_goes_on_reading_and_notices_the_end() {
    let mut terminal = Fixture::new();
    let id = terminal.active_id();
    for line in 0..200 {
        terminal.send_to(id, format!("line {line}\r\n").into_bytes());
        terminal.read_output();
    }
    let active = terminal.panel.active;
    assert!(
        terminal.panel.tabs[active]
            .terminal
            .parser
            .screen()
            .contents()
            .contains("line 199")
    );
    terminal
        .shells
        .get(&id)
        .unwrap()
        .exited
        .send("The shell ended with code 3.".into())
        .unwrap();
    terminal.read_output();
    terminal.send_to(id, b"last words".to_vec());
    std::thread::sleep(Duration::from_millis(150));
    terminal.read_output();
    let text = terminal.panel.tabs[active]
        .terminal
        .parser
        .screen()
        .contents();
    assert!(text.contains("last words"), "{text}");
    assert!(
        text.contains("The shell ended with code 3. Press Enter"),
        "{text}"
    );
    assert!(!terminal.panel.is_running());
}

#[test]
fn the_wheel_scrolls_back_and_typing_returns_to_the_end() {
    let mut terminal = Fixture::new();
    for line in 0..100 {
        terminal.print(&format!("line {line}\r\n"));
    }
    let wheel = |y| Event::MouseWheel {
        unit: MouseWheelUnit::Line,
        delta: vec2(0.0, y),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers: Modifiers::NONE,
    };
    let position = |terminal: &Fixture| {
        terminal.panel.tabs[terminal.panel.active]
            .terminal
            .parser
            .screen()
            .scrollback()
    };
    terminal.frame(vec![wheel(2.0)]);
    assert_eq!(position(&terminal), 6);
    terminal.frame(vec![wheel(-1.0)]);
    assert_eq!(position(&terminal), 3);
    terminal.frame(vec![Event::Text("x".into())]);
    assert_eq!((position(&terminal), terminal.typed().as_str()), (0, "x"));
    // A full-screen program gets arrow keys, and one that asked for the mouse gets wheel events.
    terminal.print("\x1b[?1049h");
    terminal.frame(vec![wheel(1.0)]);
    assert_eq!(terminal.typed(), "\x1b[A\x1b[A\x1b[A");
    terminal.print("\x1b[?1000h\x1b[?1006h");
    terminal.frame(vec![wheel(-1.0)]);
    let report = terminal.typed();
    assert!(
        report.starts_with("\x1b[<65;") && report.ends_with('M'),
        "{report:?}"
    );
}

#[test]
fn dragging_selects_text_from_where_the_button_went_down() {
    let mut terminal = Fixture::new();
    terminal.print("hello world");
    let shapes = terminal.frame(vec![]).shapes;
    let (start, width) = shapes
        .iter()
        .find_map(|clipped| match &clipped.shape {
            egui::Shape::Text(text) if text.galley.text().starts_with("hello") => {
                let letters = text.galley.text().len() as f32;
                Some((text.pos, text.galley.size().x / letters))
            }
            _ => None,
        })
        .unwrap();
    // The letters fill their cells, so what is clicked is what is seen.
    let (_, cols) = terminal.panel.size();
    assert!(
        (800.0 / f32::from(cols) - width).abs() < 0.2,
        "{cols} {width}"
    );
    let at = |col: f32| start + vec2((col + 0.5) * width, 4.0);
    terminal.frame(vec![Event::PointerMoved(at(6.0))]);
    terminal.frame(vec![pointer_button(
        at(6.0),
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![Event::PointerMoved(at(8.0))]);
    terminal.frame(vec![Event::PointerMoved(at(10.0))]);
    terminal.frame(vec![pointer_button(
        at(10.0),
        PointerButton::Primary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(copied(&terminal.frame(vec![Event::Copy])), Some("world"));
}

/// A folder of its own for one test, removed when the test ends.
struct RemoveDir(std::path::PathBuf);

impl Drop for RemoveDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A fresh folder for one test, so a missing child cannot exist before the test runs.
fn temp_folder(name: &str) -> std::path::PathBuf {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let root = std::env::temp_dir().join(format!(
        "agent-hub-terminal-{name}-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&root).expect("create the test folder");
    root
}

#[test]
fn a_folder_that_does_not_exist_ends_with_a_message_and_starts_nothing() {
    let root = temp_folder("missing");
    let _remove = RemoveDir(root.clone());
    let mut panel = TerminalPanel::new();
    panel.tabs[0].terminal.shell = Shell::Ended;
    panel.folder = root.join("no such folder").display().to_string();
    assert!(!panel.new_terminal((24, 80)));
    assert_eq!(panel.tabs.len(), 1);
    assert!(!panel.is_running());
    assert!(
        panel
            .folder_problem
            .as_deref()
            .is_some_and(|problem| problem.ends_with("is not a folder."))
    );
    panel.stop();
    assert!(!panel.is_running());
}

#[test]
fn titles_are_cleaned_of_controls_bidi_and_line_breaks() {
    let bidi = [
        '\u{061c}', '\u{200e}', '\u{200f}', '\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}',
        '\u{202e}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}',
    ];
    let mut hostile = String::from("a\x00b\nc\rd\te\u{7f}f\u{2028}g\u{2029}h");
    hostile.extend(bidi);
    hostile.push('i');
    assert_eq!(
        clean_title(hostile.as_bytes()).as_deref(),
        Some("abcdefghi")
    );
    let long = "ą".repeat(50);
    let cleaned = clean_title(long.as_bytes()).unwrap();
    assert_eq!(cleaned.chars().count(), MAX_TITLE_CHARS);
    assert_eq!(cleaned, "ą".repeat(MAX_TITLE_CHARS));
    assert_eq!(clean_title(b"\x1b\x07"), None);
    assert_eq!(clean_title(b""), None);
    assert!(clean_title(b"bad\xffutf8").is_some());
}

#[test]
fn a_program_title_names_the_tab() {
    let mut terminal = Fixture::new();
    let default = terminal.panel.tabs[0].default_name.clone();
    terminal.print("\x1b]2;hello\x07");
    assert_eq!(terminal.panel.tabs[0].display_name(), "hello");
    terminal.print("\x1b]1;icon\x07");
    assert_eq!(terminal.panel.tabs[0].display_name(), "hello");
    terminal.print("\x1b]0;hi\u{202e}\x07");
    assert_eq!(terminal.panel.tabs[0].display_name(), "hi");
    terminal.print("\x1b]2;\x07");
    assert_eq!(terminal.panel.tabs[0].display_name(), default);
    terminal.print("\x1b]2;one;two\x07");
    assert_eq!(terminal.panel.tabs[0].display_name(), "one;two");

    let sequence: &[u8] = b"\x1b]2;abc\x07";
    for split in 0..=sequence.len() {
        let mut cut = Terminal::new((24, 80), 100);
        cut.process(&sequence[..split]);
        cut.process(&sequence[split..]);
        assert_eq!(cut.title(), Some("abc"), "cut at {split}");
    }
}

#[test]
fn mouse_reports_use_the_encoding_the_program_asks_for() {
    let mut terminal = Fixture::new();
    terminal.print("hello");
    let (origin, width) = terminal.terminal_origin("hello");
    let pos = cell_at(origin, width, 0);
    let press = || pointer_button(pos, PointerButton::Primary, true, Modifiers::NONE);
    let release = || pointer_button(pos, PointerButton::Primary, false, Modifiers::NONE);

    terminal.print("\x1b[?1000h");
    terminal.frame(vec![Event::PointerMoved(pos)]);
    terminal.frame(vec![press()]);
    terminal.frame(vec![release()]);
    assert_eq!(terminal.typed_bytes(), b"\x1b[M !!\x1b[M#!!");
    terminal.print("\x1b[?1000l");

    terminal.print("\x1b[?1000h\x1b[?1005h");
    terminal.frame(vec![Event::PointerMoved(pos)]);
    terminal.frame(vec![press()]);
    terminal.frame(vec![release()]);
    assert_eq!(terminal.typed_bytes(), b"\x1b[M !!\x1b[M#!!");
    terminal.print("\x1b[?1005l\x1b[?1000l");

    terminal.print("\x1b[?1000h\x1b[?1015h");
    terminal.frame(vec![Event::PointerMoved(pos)]);
    terminal.frame(vec![press()]);
    terminal.frame(vec![release()]);
    assert_eq!(terminal.typed_bytes(), b"\x1b[32;1;1M\x1b[35;1;1M");
    terminal.print("\x1b[?1015l\x1b[?1000l");

    terminal.print("\x1b[?1000h\x1b[?1006h");
    terminal.frame(vec![Event::PointerMoved(pos)]);
    terminal.frame(vec![press()]);
    terminal.frame(vec![release()]);
    assert_eq!(terminal.typed_bytes(), b"\x1b[<0;1;1M\x1b[<0;1;1m");
}

#[test]
fn press_only_mouse_mode_skips_releases() {
    let mut terminal = Fixture::new();
    terminal.print("hello");
    let (origin, width) = terminal.terminal_origin("hello");
    let pos = cell_at(origin, width, 0);
    terminal.print("\x1b[?9h\x1b[?1006h");
    terminal.frame(vec![Event::PointerMoved(pos)]);
    terminal.frame(vec![pointer_button(
        pos,
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![pointer_button(
        pos,
        PointerButton::Primary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(terminal.typed_bytes(), b"\x1b[<0;1;1M");
    terminal.print("\x1b[?9l");
    terminal.frame(vec![pointer_button(
        pos,
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![pointer_button(
        pos,
        PointerButton::Primary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(terminal.typed_bytes(), b"");
}

#[test]
fn button_motion_is_sent_only_while_a_button_is_down_and_when_the_cell_changes() {
    let mut terminal = Fixture::new();
    terminal.print("hello");
    let (origin, width) = terminal.terminal_origin("hello");
    let first = cell_at(origin, width, 0);
    let second = cell_at(origin, width, 1);
    terminal.print("\x1b[?1002h\x1b[?1006h");
    terminal.frame(vec![Event::PointerMoved(first)]);
    assert_eq!(terminal.typed_bytes(), b"", "no motion without a button");
    terminal.frame(vec![pointer_button(
        first,
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![Event::PointerMoved(second)]);
    terminal.frame(vec![Event::PointerMoved(second)]);
    terminal.frame(vec![pointer_button(
        second,
        PointerButton::Primary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(
        terminal.typed_bytes(),
        b"\x1b[<0;1;1M\x1b[<32;2;1M\x1b[<0;2;1m"
    );
}

#[test]
fn any_motion_is_sent_without_a_button_and_with_one_held() {
    let mut terminal = Fixture::new();
    terminal.print("hello");
    let (origin, width) = terminal.terminal_origin("hello");
    let first = cell_at(origin, width, 0);
    let second = cell_at(origin, width, 1);
    terminal.print("\x1b[?1003h\x1b[?1006h");
    terminal.frame(vec![Event::PointerMoved(first)]);
    terminal.frame(vec![Event::PointerMoved(second)]);
    terminal.frame(vec![Event::PointerMoved(second)]);
    terminal.frame(vec![pointer_button(
        second,
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![Event::PointerMoved(first)]);
    terminal.frame(vec![pointer_button(
        first,
        PointerButton::Primary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(
        terminal.typed_bytes(),
        b"\x1b[<35;1;1M\x1b[<35;2;1M\x1b[<0;2;1M\x1b[<32;1;1M\x1b[<0;1;1m"
    );
}

#[test]
#[cfg(not(target_os = "macos"))]
fn shift_drag_selects_text_while_the_program_asks_for_the_mouse() {
    let mut terminal = Fixture::new();
    terminal.print("hello world");
    let (origin, width) = terminal.terminal_origin("hello");
    let first = cell_at(origin, width, 0);
    let last = cell_at(origin, width, 4);
    terminal.print("\x1b[?1003h\x1b[?1006h");
    terminal.frame_with(
        vec![Event::PointerMoved(first)],
        Modifiers::SHIFT,
        vec2(800.0, 600.0),
    );
    terminal.frame_with(
        vec![pointer_button(
            first,
            PointerButton::Primary,
            true,
            Modifiers::SHIFT,
        )],
        Modifiers::SHIFT,
        vec2(800.0, 600.0),
    );
    terminal.frame_with(
        vec![Event::PointerMoved(last)],
        Modifiers::SHIFT,
        vec2(800.0, 600.0),
    );
    terminal.frame_with(
        vec![pointer_button(
            last,
            PointerButton::Primary,
            false,
            Modifiers::SHIFT,
        )],
        Modifiers::SHIFT,
        vec2(800.0, 600.0),
    );
    assert_eq!(terminal.typed_bytes(), b"");
    assert_eq!(copied(&terminal.frame(vec![Event::Copy])), Some("hello"));
}

#[test]
fn mouse_sequences_and_resets_survive_being_cut_at_every_byte() {
    for (sequence, encoding) in [
        (&b"\x1b[?1000h"[..], MouseEncoding::X10),
        (&b"\x1b[?1000h\x1b[?1005h"[..], MouseEncoding::Utf8),
        (&b"\x1b[?1000h\x1b[?1006h"[..], MouseEncoding::Sgr),
        (&b"\x1b[?1000h\x1b[?1015h"[..], MouseEncoding::Urxvt),
        (
            &b"\x1b[?1000h\x1b[?1015h\x1b[?1015l"[..],
            MouseEncoding::X10,
        ),
    ] {
        for split in 0..=sequence.len() {
            let mut terminal = Terminal::new((24, 80), 100);
            terminal.process(&sequence[..split]);
            terminal.process(&sequence[split..]);
            assert_eq!(
                terminal.mouse_encoding(),
                encoding,
                "{sequence:?} cut at {split}"
            );
            assert_eq!(
                terminal.mouse_mode(),
                vt100::MouseProtocolMode::PressRelease,
                "{sequence:?} cut at {split}"
            );
        }
    }
    for (sequence, mode) in [
        (&b"\x1b[?9h"[..], vt100::MouseProtocolMode::Press),
        (&b"\x1b[?1002h"[..], vt100::MouseProtocolMode::ButtonMotion),
        (&b"\x1b[?1003h"[..], vt100::MouseProtocolMode::AnyMotion),
    ] {
        for split in 0..=sequence.len() {
            let mut terminal = Terminal::new((24, 80), 100);
            terminal.process(&sequence[..split]);
            terminal.process(&sequence[split..]);
            assert_eq!(terminal.mouse_mode(), mode, "{sequence:?} cut at {split}");
        }
    }
    for reset in [&b"\x1bc"[..], &b"\x1b[!p"[..]] {
        for split in 0..=reset.len() {
            let mut terminal = Terminal::new((24, 80), 100);
            terminal.process(b"\x1b[?1003h\x1b[?1015h");
            assert!(terminal.reports_mouse());
            terminal.process(&reset[..split]);
            terminal.process(&reset[split..]);
            assert!(
                !terminal.reports_mouse(),
                "{reset:?} cut at {split} must reset the mode"
            );
            assert_eq!(
                terminal.mouse_encoding(),
                MouseEncoding::X10,
                "{reset:?} cut at {split} must reset the encoding"
            );
        }
    }
}

#[test]
fn new_terminal_adds_tabs_up_to_eight() {
    let mut terminal = Fixture::new();
    let shell = env::shell_name();
    assert_eq!(terminal.panel.tabs[0].default_name, format!("{shell} 1"));
    for number in 2..=MAX_TABS {
        terminal.click_text("New terminal");
        assert_eq!(terminal.panel.tabs.len(), number);
        assert_eq!(terminal.panel.active, number - 1);
        assert_eq!(
            terminal.panel.tabs[number - 1].default_name,
            format!("{shell} {number}")
        );
    }
    terminal.click_text("New terminal");
    assert_eq!(terminal.panel.tabs.len(), MAX_TABS);
    assert!(terminal.panel.add_tab((24, 80)).is_none());
}

#[test]
fn closing_a_tab_asks_only_while_its_shell_runs() {
    let mut terminal = Fixture::new();
    let first = terminal.panel.tabs[0].id;
    assert!(terminal.panel.tabs[0].terminal.is_running());
    let running = terminal.add_fake_tab(true);
    terminal.frame(vec![]);
    let running_title = terminal.panel.tabs[1].display_name().to_owned();

    terminal.click_close_for(&running_title);
    assert_eq!(terminal.panel.pending_close, Some(running));
    assert_eq!(terminal.panel.tabs.len(), 2);
    terminal.click_text("Cancel");
    assert_eq!(terminal.panel.pending_close, None);
    assert_eq!(terminal.panel.tabs.len(), 2);

    terminal.click_close_for(&running_title);
    terminal.click_text("Close");
    assert_eq!(terminal.panel.tabs.len(), 1);
    assert_eq!(terminal.panel.tabs[0].id, first);

    // A shell that has ended closes with a middle click and asks nobody.
    let ended = terminal.add_fake_tab(false);
    terminal.frame(vec![]);
    let ended_title = terminal.panel.tabs[1].display_name().to_owned();
    let pos = terminal.find_text_rect(&ended_title).center();
    terminal.click_at(pos, PointerButton::Middle);
    assert_eq!(terminal.panel.pending_close, None);
    assert!(!terminal.panel.tabs.iter().any(|tab| tab.id == ended));

    // A running tab asks on a middle click too.
    let running_again = terminal.add_fake_tab(true);
    terminal.frame(vec![]);
    let title = terminal.panel.tabs[1].display_name().to_owned();
    let pos = terminal.find_text_rect(&title).center();
    terminal.click_at(pos, PointerButton::Middle);
    assert_eq!(terminal.panel.pending_close, Some(running_again));
    terminal.click_text("Cancel");
    assert_eq!(terminal.panel.tabs.len(), 2);
}

#[test]
fn closing_first_middle_and_last_tab_picks_the_next_active_tab() {
    let mut terminal = Fixture::new();
    terminal.panel.tabs[0].terminal.shell = Shell::Ended;
    let second = terminal.add_fake_tab(false);
    let third = terminal.add_fake_tab(false);
    terminal.add_fake_tab(false);
    terminal.panel.select_tab(1);
    terminal.frame(vec![]);
    let titles: Vec<String> = terminal
        .panel
        .tabs
        .iter()
        .map(|tab| tab.display_name().to_owned())
        .collect();
    assert_eq!(terminal.panel.tabs[terminal.panel.active].id, second);

    // Closing the active middle tab chooses the next one.
    terminal.click_close_for(&titles[1]);
    assert_eq!(terminal.panel.tabs.len(), 3);
    assert_eq!(terminal.panel.tabs[terminal.panel.active].id, third);

    // Closing the first tab keeps the active tab and moves its index down.
    terminal.click_close_for(&titles[0]);
    assert_eq!(terminal.panel.tabs.len(), 2);
    assert_eq!(terminal.panel.tabs[terminal.panel.active].id, third);

    // Closing the active last tab chooses the previous one.
    terminal.panel.select_tab(1);
    terminal.frame(vec![]);
    terminal.click_close_for(&titles[3]);
    assert_eq!(terminal.panel.tabs.len(), 1);
    assert_eq!(terminal.panel.tabs[terminal.panel.active].id, third);

    terminal.click_close_for(&titles[2]);
    assert!(terminal.panel.tabs.is_empty());
    assert_eq!(terminal.panel.active, 0);
    assert!(!terminal.panel.is_running());
    let output = terminal.frame(vec![]);
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape_text(&clipped.shape, &mut texts);
    }
    assert!(
        texts.iter().any(|text| text == ENTER),
        "the start view shows: {texts:?}"
    );
}

#[test]
fn background_tabs_keep_reading_output_and_show_a_dot() {
    let mut terminal = Fixture::new();
    let second = terminal.add_fake_tab(true);
    let second_title = terminal.panel.tabs[1].display_name().to_owned();
    terminal.panel.select_tab(0);
    terminal.frame(vec![]);

    terminal.send_to(second, b"background-only".to_vec());
    terminal.read_output();
    let output = terminal.frame(vec![]);
    assert!(terminal.panel.tabs[1].has_new_output);
    assert!(!terminal.panel.tabs[0].has_new_output);
    assert!(
        terminal.panel.tabs[1]
            .terminal
            .parser
            .screen()
            .contents()
            .contains("background-only")
    );
    let mut visible = Vec::new();
    for clipped in &output.shapes {
        collect_shape_text(&clipped.shape, &mut visible);
    }
    assert!(
        !visible.iter().any(|text| text.contains("background-only")),
        "the background tab must not paint: {visible:?}"
    );

    terminal.click_text(&second_title);
    let output = terminal.frame(vec![]);
    assert_eq!(terminal.active_id(), second);
    assert!(!terminal.panel.tabs[1].has_new_output);
    let mut visible = Vec::new();
    for clipped in &output.shapes {
        collect_shape_text(&clipped.shape, &mut visible);
    }
    assert!(
        visible.iter().any(|text| text.contains("background-only")),
        "the chosen tab paints its screen: {visible:?}"
    );
}

#[test]
fn scrollback_choice_applies_to_new_terminals_only_and_fits_memory() {
    assert_eq!(SCROLLBACK_CHOICES, [1_000, 5_000, 20_000]);
    let largest = *SCROLLBACK_CHOICES.last().unwrap();
    assert!(
        largest * 200 * 32 * MAX_TABS <= 1_073_741_824usize,
        "eight terminals of 200 columns must fit in about a gigabyte"
    );
    let mut terminal = Fixture::new();
    let capacity = |terminal: &Fixture, index: usize| {
        terminal.panel.tabs[index]
            .terminal
            .parser
            .screen()
            .scrollback_capacity()
    };
    assert_eq!(capacity(&terminal, 0), DEFAULT_SCROLLBACK_LINES);
    for choice in SCROLLBACK_CHOICES {
        terminal.panel.scrollback_lines = choice;
        terminal.add_fake_tab(false);
        let last = terminal.panel.tabs.len() - 1;
        assert_eq!(capacity(&terminal, last), choice);
        assert_eq!(capacity(&terminal, 0), DEFAULT_SCROLLBACK_LINES);
    }
}

#[test]
fn the_controls_fit_in_a_narrow_window() {
    let mut terminal = Fixture::new();
    terminal.panel.folder = ".".to_owned();
    let width = 420.0;
    let output = terminal.frame_with(vec![], Modifiers::NONE, vec2(width, 300.0));
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_text_positions(&clipped.shape, &mut positions);
    }
    for (text, rect) in &positions {
        assert!(
            rect.left() >= -0.5 && rect.right() <= width + 0.5,
            "{text:?} is outside the narrow window: {rect:?}"
        );
    }
    for control in ["New terminal", "Clear", "Scrollback"] {
        assert!(
            positions.iter().any(|(text, _)| text == control),
            "{control}"
        );
    }
}

#[test]
fn keyboard_shortcuts_switch_add_and_close_tabs() {
    let mut terminal = Fixture::new();
    let first = terminal.active_id();
    let second = terminal.add_fake_tab(false);
    terminal.panel.select_tab(0);
    terminal.frame(vec![]);

    terminal.frame(vec![key(Key::Tab, Modifiers::CTRL)]);
    assert_eq!(terminal.active_id(), second);
    terminal.frame(vec![key(Key::Tab, Modifiers::CTRL | Modifiers::SHIFT)]);
    assert_eq!(terminal.active_id(), first);

    terminal.frame(vec![key(Key::T, Modifiers::CTRL | Modifiers::SHIFT)]);
    assert_eq!(terminal.panel.tabs.len(), 3);
    terminal.frame(vec![key(Key::W, Modifiers::CTRL | Modifiers::SHIFT)]);
    assert_eq!(terminal.panel.tabs.len(), 2);
}

#[test]
fn stopping_ends_the_session_of_every_tab() {
    let mut terminal = Fixture::new();
    terminal.add_fake_tab(true);
    terminal.add_fake_tab(true);
    terminal.panel.stop();
    assert!(!terminal.panel.is_running());
    assert_eq!(terminal.shells.len(), 3);
    for shell in terminal.shells.values() {
        let end = shell.typed.try_recv();
        assert_eq!(end, Err(std::sync::mpsc::TryRecvError::Disconnected));
    }
}

#[test]
fn a_button_is_released_where_it_was_pressed() {
    let mut terminal = Fixture::new();
    let first = terminal.active_id();
    let second = terminal.add_fake_tab(true);
    terminal.panel.select_tab(0);
    for id in [first, second] {
        terminal.send_to(id, b"\x1b[?1002h\x1b[?1006h".to_vec());
    }
    terminal.frame(vec![]);
    let (origin, width) = {
        terminal.print("M");
        terminal.terminal_origin("M")
    };
    let [near, far] = [2, 5].map(|col| cell_at(origin, width, col));
    let button =
        |pos, pressed, modifiers| pointer_button(pos, PointerButton::Primary, pressed, modifiers);
    terminal.frame(vec![
        Event::PointerMoved(near),
        button(near, true, Modifiers::NONE),
    ]);
    assert_eq!(terminal.typed(), "\x1b[<0;3;1M");

    // Leaving the tab ends the press for its program, and the other one never hears of it.
    terminal.frame(vec![key(Key::Tab, Modifiers::CTRL)]);
    assert_eq!(terminal.active_id(), second);
    terminal.frame(vec![Event::PointerMoved(far)]);
    terminal.frame(vec![button(far, false, Modifiers::NONE)]);
    assert_eq!(terminal.typed(), "");
    assert!(terminal.panel.tabs[1].terminal.selection.is_none());
    terminal.panel.select_tab(0);
    assert_eq!(terminal.typed(), "\x1b[<0;3;1m");

    // Outside of the terminal and with Shift it counts as well.
    terminal.frame(vec![
        Event::PointerMoved(near),
        button(near, true, Modifiers::NONE),
    ]);
    let above = pos2(near.x, 1.0);
    terminal.frame(vec![
        Event::PointerMoved(above),
        button(above, false, Modifiers::SHIFT),
    ]);
    assert!(terminal.typed().ends_with("1m"));

    // A press with Shift is the user's own, so its release is too.
    terminal.frame_with(
        vec![
            Event::PointerMoved(near),
            button(near, true, Modifiers::SHIFT),
        ],
        Modifiers::SHIFT,
        vec2(800.0, 600.0),
    );
    terminal.frame(vec![button(near, false, Modifiers::NONE)]);
    assert_eq!(terminal.typed(), "");

    // The same when a new tab takes over.
    terminal.frame(vec![button(near, true, Modifiers::NONE)]);
    terminal.typed();
    terminal.panel.add_tab((24, 80));
    terminal.panel.select_tab(0);
    assert_eq!(terminal.typed(), "\x1b[<0;3;1m");
    assert!(terminal.panel.tabs[0].terminal.held_buttons.is_empty());

    // The window can lose the mouse without a word about the button.
    for lost in [Event::WindowFocused(false), Event::PointerGone] {
        terminal.frame(vec![Event::PointerMoved(near)]);
        terminal.frame(vec![button(near, true, Modifiers::NONE)]);
        terminal.typed();
        terminal.frame(vec![Event::WindowFocused(true), lost.clone()]);
        let typed = terminal.typed();
        if lost == Event::PointerGone {
            assert_eq!(typed, "", "it can come back with the button down");
            terminal.frame(vec![button(near, false, Modifiers::NONE)]);
            assert_eq!(terminal.typed(), "\x1b[<0;3;1m");
        } else {
            assert_eq!(typed, "\x1b[<0;3;1m");
            terminal.frame(vec![button(near, false, Modifiers::NONE)]);
            assert_eq!(terminal.typed(), "", "it is released once");
        }
    }
}

#[test]
fn every_button_is_released_on_its_own() {
    let mut terminal = Fixture::new();
    terminal.print("\x1b[?1002h\x1b[?1006h");
    let (origin, width) = {
        terminal.print("M");
        terminal.terminal_origin("M")
    };
    let [near, far] = [2, 5].map(|col| cell_at(origin, width, col));
    terminal.frame(vec![Event::PointerMoved(near)]);
    for (button, pressed) in [
        (PointerButton::Primary, true),
        (PointerButton::Secondary, true),
        (PointerButton::Primary, false),
    ] {
        terminal.frame(vec![pointer_button(near, button, pressed, Modifiers::NONE)]);
    }
    assert_eq!(terminal.typed(), "\x1b[<0;3;1M\x1b[<2;3;1M\x1b[<0;3;1m");
    terminal.frame(vec![Event::PointerMoved(far)]);
    terminal.frame(vec![pointer_button(
        far,
        PointerButton::Secondary,
        false,
        Modifiers::NONE,
    )]);
    assert_eq!(terminal.typed(), "\x1b[<34;6;1M\x1b[<2;6;1m");
}

#[test]
fn a_drag_over_the_edge_of_the_old_encoding_still_ends() {
    let mut terminal = Fixture::new();
    let wide = vec2(4000.0, 600.0);
    for _ in 0..2 {
        terminal.frame_with(vec![], Modifiers::NONE, wide);
        std::thread::sleep(RESIZE_SETTLE);
    }
    terminal.frame_with(vec![], Modifiers::NONE, wide);
    assert!(terminal.panel.tabs[0].terminal.size().1 > 230);
    terminal.print("\x1b[?1002hM");
    let (origin, width) = terminal.terminal_origin("M");
    let mut drag = |from, to| {
        let [from, to] = [from, to].map(|col| cell_at(origin, width, col));
        let button =
            |pos, pressed| pointer_button(pos, PointerButton::Primary, pressed, Modifiers::NONE);
        for events in [
            vec![Event::PointerMoved(from)],
            vec![button(from, true)],
            vec![Event::PointerMoved(to)],
            vec![button(to, false)],
        ] {
            terminal.frame_with(events, Modifiers::NONE, wide);
        }
        terminal.typed_bytes()
    };
    // Column 223 counts from 1 and is the last one that a byte can hold.
    let report = |code: u8| [0x1b, b'[', b'M', code + 32, 221 + 32, 33].to_vec();
    assert_eq!(drag(220, 226), [report(0), report(3)].concat());
    assert_eq!(
        drag(226, 220),
        Vec::<u8>::new(),
        "it never heard of the press"
    );
}

#[test]
fn a_key_that_presses_a_button_does_not_reach_the_shell() {
    let mut terminal = Fixture::new();
    let enter = || {
        vec![
            key(Key::Enter, Modifiers::NONE),
            key(Key::Space, Modifiers::NONE),
        ]
    };
    let walk_to = |terminal: &mut Fixture, label: &str| {
        let folder = terminal.panel.folder.clone();
        terminal.click_text(&folder);
        let place = terminal.find_text_rect(label).center();
        for _ in 0..30 {
            terminal.frame(vec![key(Key::Tab, Modifiers::NONE)]);
            let focused = terminal.ctx.memory(|memory| memory.focused());
            let response = focused.and_then(|id| terminal.ctx.read_response(id));
            if response.is_some_and(|response| response.rect.contains(place)) {
                return;
            }
        }
        panic!("Tab does not lead to {label}");
    };
    terminal.frame(vec![Event::Paste("one\ntwo".to_owned())]);
    walk_to(&mut terminal, "Paste");
    terminal.frame(enter());
    assert!(terminal.panel.tabs[0].terminal.paste.is_none());
    terminal.frame(vec![]);
    assert_eq!(
        terminal.typed(),
        "one\rtwo",
        "without an Enter that runs the last line"
    );

    let first = terminal.active_id();
    terminal.add_fake_tab(true);
    terminal.frame(vec![key(Key::W, Modifiers::CTRL | Modifiers::SHIFT)]);
    assert!(terminal.panel.pending_close.is_some());
    walk_to(&mut terminal, "Close");
    terminal.frame(enter());
    terminal.frame(vec![]);
    assert_eq!(terminal.active_id(), first, "the second one is closed");
    assert_eq!(terminal.typed(), "");
}

#[test]
fn what_was_typed_before_a_shortcut_goes_to_the_tab_that_was_shown() {
    let mut terminal = Fixture::new();
    let second = terminal.add_fake_tab(true);
    let third = terminal.add_fake_tab(true);
    terminal.panel.select_tab(0);
    terminal.frame(vec![]);
    terminal.click(pos2(300.0, 300.0));
    let first = terminal.active_id();
    let next = || key(Key::Tab, Modifiers::CTRL);
    let text = |text: &str| Event::Text(text.to_owned());
    terminal.frame(vec![
        text("a"),
        key(Key::Enter, Modifiers::NONE),
        next(),
        text("b"),
        next(),
        text("c"),
    ]);
    assert_eq!(terminal.active_id(), third);
    for (id, expected) in [(first, "a\r"), (second, "b"), (third, "c")] {
        let typed: Vec<u8> = terminal.shells[&id].typed.try_iter().flatten().collect();
        assert_eq!(String::from_utf8(typed).unwrap(), expected);
    }
}

#[test]
fn a_terminal_that_enter_started_has_the_keyboard() {
    let mut terminal = Fixture::new();
    terminal.panel.tabs[0].terminal.shell = Shell::Ended;
    terminal.frame(vec![key(Key::W, Modifiers::CTRL | Modifiers::SHIFT)]);
    assert!(terminal.panel.tabs.is_empty());
    terminal.frame(vec![]);
    terminal.frame(vec![key(Key::Enter, Modifiers::NONE)]);
    assert_eq!(terminal.panel.tabs.len(), 1);
    terminal.frame(vec![]);
    assert!(terminal.panel.tabs[0].terminal.is_focused);
}

#[test]
fn a_title_that_never_ends_keeps_little_memory() {
    #[derive(Default)]
    struct Titles(Vec<usize>);
    impl vt100::Callbacks for Titles {
        fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
            self.0.push(title.len());
        }
    }
    let [rows, cols] = [24, 80].map(|count| NonZeroU16::new(count).unwrap());
    let mut parser = vt100::Parser::new_with_callbacks(rows, cols, 0, Titles::default());
    parser.process(b"\x1b]2;");
    for _ in 0..100 {
        parser.process(&[b'x'; 10_000]);
    }
    parser.process(b"\x07after");
    assert!(parser.callbacks().0.iter().all(|&length| length <= 1024));
    assert_eq!(parser.callbacks().0.len(), 1);
    assert_eq!(parser.screen().contents(), "after");
}

#[test]
fn a_drag_that_began_in_another_tab_selects_nothing() {
    let mut terminal = Fixture::new();
    terminal.add_fake_tab(true);
    terminal.panel.select_tab(0);
    let [from, to, further] = [300.0, 350.0, 400.0].map(|x| pos2(x, 300.0));
    terminal.frame(vec![Event::PointerMoved(from)]);
    terminal.frame(vec![pointer_button(
        from,
        PointerButton::Primary,
        true,
        Modifiers::NONE,
    )]);
    terminal.frame(vec![Event::PointerMoved(to)]);
    assert!(terminal.panel.tabs[0].terminal.selection.is_some());
    terminal.frame(vec![key(Key::Tab, Modifiers::CTRL)]);
    terminal.frame(vec![Event::PointerMoved(further)]);
    assert_eq!(terminal.panel.active, 1);
    assert!(terminal.panel.tabs[1].terminal.selection.is_none());
}

#[test]
fn a_click_on_a_tab_does_not_reach_the_program_behind_it() {
    let mut terminal = Fixture::new();
    let first = terminal.active_id();
    terminal.add_fake_tab(true);
    terminal.send_to(first, b"\x1b[?1000h\x1b[?1006hM".to_vec());
    terminal.panel.select_tab(1);
    let name = terminal.panel.tabs[0].default_name.clone();
    let tab = terminal.find_text_rect(&name).center();
    terminal.frame(vec![Event::PointerMoved(tab)]);
    let inside = pos2(300.0, 300.0);
    let button = |pressed| pointer_button(tab, PointerButton::Primary, pressed, Modifiers::NONE);
    terminal.frame(vec![button(true)]);
    terminal.frame(vec![button(false), Event::PointerMoved(inside)]);
    terminal.panel.select_tab(0);
    terminal.frame(vec![button(true), Event::PointerMoved(inside)]);
    assert_eq!(terminal.typed(), "");
}

#[test]
fn moving_the_mouse_keeps_the_selection_and_the_place_in_the_scrollback() {
    let mut terminal = Fixture::new();
    terminal.print(&"line\r\n".repeat(100));
    terminal.print("\x1b[?1003h\x1b[?1006h");
    let shown = &mut terminal.panel.tabs[0].terminal;
    shown.scroll(20);
    let selection = Selection {
        anchor: (1, 0),
        head: (1, 3),
    };
    shown.selection = Some(selection);
    terminal.frame(vec![Event::PointerMoved(pos2(300.0, 300.0))]);
    terminal.frame(vec![Event::PointerMoved(pos2(400.0, 400.0))]);
    assert!(terminal.typed().contains("\x1b[<35;"));
    let shown = &terminal.panel.tabs[0].terminal;
    assert!(shown.selection.is_some());
    assert_eq!(shown.parser.screen().scrollback(), 20);
}

#[test]
fn shortcuts_stay_away_from_the_shell_while_it_is_asked_whether_to_close() {
    let mut terminal = Fixture::new();
    let shortcut = Modifiers::CTRL | Modifiers::SHIFT;
    for _ in 0..3 {
        terminal.frame(vec![key(Key::W, shortcut)]);
        assert!(terminal.panel.pending_close.is_some());
    }
    terminal.frame(vec![key(Key::T, shortcut), key(Key::Tab, Modifiers::CTRL)]);
    assert_eq!(terminal.panel.tabs.len(), 1);
    assert_eq!(terminal.typed(), "");
}

#[test]
fn all_tabs_together_take_over_one_frame_of_output_and_none_starves() {
    let mut terminal = Fixture::new();
    for _ in 1..4 {
        terminal.add_fake_tab(true);
    }
    let ids: Vec<u64> = terminal.panel.tabs.iter().map(|tab| tab.id).collect();
    for id in &ids {
        for _ in 0..16 {
            terminal.send_to(*id, vec![b'x'; 8192]);
        }
    }
    let waiting = |terminal: &Fixture| -> Vec<bool> {
        terminal
            .panel
            .tabs
            .iter()
            .map(|tab| tab.terminal.parser.screen().contents().contains('x'))
            .collect()
    };
    terminal.read_output();
    assert_eq!(
        waiting(&terminal)
            .iter()
            .filter(|&&has_read| has_read)
            .count(),
        1
    );
    for _ in 1..4 {
        terminal.read_output();
    }
    assert_eq!(waiting(&terminal), [true; 4]);
}

#[test]
fn the_mouse_encoding_chosen_last_counts_and_answers_have_a_limit() {
    let encoding = |text: &str| {
        let mut terminal = Terminal::new((24, 80), 100);
        terminal.process(text.as_bytes());
        terminal.mouse_encoding()
    };
    assert_eq!(encoding("\x1b[?1006h\x1b[?1015h"), MouseEncoding::Urxvt);
    assert_eq!(encoding("\x1b[?1015h\x1b[?1006h"), MouseEncoding::Sgr);
    assert_eq!(encoding("\x1b[?1000;1015h"), MouseEncoding::Urxvt);
    // As in xterm: one takes the place of the other, and only the one that is on can be switched off.
    for (text, expected) in [
        ("\x1b[?1006h\x1b[?1015h\x1b[?1015l", MouseEncoding::X10),
        ("\x1b[?1006h\x1b[?1015h\x1b[?1006h", MouseEncoding::Sgr),
        ("\x1b[?1015h\x1b[?1006h\x1b[?1006l", MouseEncoding::X10),
        ("\x1b[?1006h\x1b[?1015l", MouseEncoding::Sgr),
        ("\x1b[?1015h\x1b[?1006l", MouseEncoding::Urxvt),
        ("\x1b[?1006;1015h", MouseEncoding::Urxvt),
        ("\x1b[?1015;1006h", MouseEncoding::Sgr),
        ("\x1b[?1015h\x1b[?1000h", MouseEncoding::Urxvt),
        ("\x1b[?1015h\x1bc", MouseEncoding::X10),
    ] {
        assert_eq!(encoding(text), expected, "{text:?}");
        let mut cut = Terminal::new((24, 80), 100);
        for byte in text.bytes() {
            cut.process(&[byte]);
        }
        assert_eq!(cut.mouse_encoding(), expected, "{text:?} byte by byte");
    }
    let mut terminal = Terminal::new((24, 80), 100);
    terminal.process(&b"\x1b[>c".repeat(100_000));
    assert!(terminal.parser.callbacks().answers.len() <= MAX_ANSWER_BYTES);
    terminal.paste = Some(keys::prepare_paste("a\nb", false));
    terminal.end("over");
    assert!(terminal.paste.is_none());
}

fn collect_shape_text(shape: &egui::Shape, out: &mut Vec<String>) {
    match shape {
        egui::Shape::Text(text) => out.push(text.galley.text().to_owned()),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_shape_text(shape, out);
            }
        }
        _ => {}
    }
}

#[test]
fn random_output_and_sizes_never_stop_the_window() {
    const PARTS: &[&str] = &[
        "\x1b[",
        "\x1b[?",
        "\x1b]0;t\x07",
        "\x1b]2;title\x07",
        "\x1b]0;bad\u{202e}\n\x07",
        "\x1b]2;",
        "\x1b(0",
        "\x1bM",
        "\x1bD",
        "\x1b7",
        "\x1b8",
        "\x1bc",
        "\x1b[!p",
        "\x1b[?1049h",
        "\x1b[?1049l",
        "\x1b[?6h",
        "\x1b[?9h",
        "\x1b[?9l",
        "\x1b[?1000h",
        "\x1b[?1000l",
        "\x1b[?1002h",
        "\x1b[?1002l",
        "\x1b[?1003h",
        "\x1b[?1003l",
        "\x1b[?1005h",
        "\x1b[?1005l",
        "\x1b[?1006h",
        "\x1b[?1006l",
        "\x1b[?1015h",
        "\x1b[?1015l",
        "\x1b[M",
        "\x1b[M !!",
        "\x1b[M#!!",
        "\x1b[32;1;1M",
        "\x1b[<0;1;1M",
        "\x1b[<0;1;1m",
        "\x1b[2J",
        "\x1b[3J",
        "\x1b[K",
        "\x1b[1;1H",
        "\x1b[999;999H",
        "\x1b[5;2r",
        "\x1b[38;5;300m",
        "\x1b[38;2;1;2m",
        "\x1b[7m",
        "\x1b[0m",
        ";",
        "0",
        "1",
        "7",
        "1015",
        "65535",
        "99999999999",
        "漢",
        "e\u{301}",
        "\u{200d}👩",
        "\t",
        "\r",
        "\n",
        "\x08",
        "abc",
        "\u{0}",
        "\u{9b}",
        "\u{fffd}",
        " ",
    ];
    const ENDS: &[u8] = b"ABCDEFGHIJKLMPSTXZ@`abcdefghlmnpqrstu";
    let mut seed: u64 = 20_261_221;
    let mut random = |count: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        usize::try_from(seed % count as u64).unwrap()
    };
    let rounds = std::env::var("FUZZ_ROUNDS").map_or(300, |text| text.parse().unwrap());
    let mut terminal = Fixture::new();
    for round in 0..rounds {
        let mut text = Vec::new();
        for _ in 0..random(60) {
            match random(4) {
                0 => text.push(ENDS[random(ENDS.len())]),
                1 => text.push(u8::try_from(random(256)).unwrap()),
                _ => text.extend_from_slice(PARTS[random(PARTS.len())].as_bytes()),
            }
        }
        {
            let active = terminal.panel.active;
            let tab = &mut terminal.panel.tabs[active];
            let mut start = 0;
            while start < text.len() {
                let end = (start + 1 + random(7)).min(text.len());
                tab.terminal.process(&text[start..end]);
                start = end;
            }
            if let Some(title) = tab.terminal.title() {
                assert!(title.chars().count() <= MAX_TITLE_CHARS);
                assert!(title.chars().all(|ch| {
                    !ch.is_control()
                        && !is_bidi_control(ch)
                        && !matches!(ch, '\u{2028}' | '\u{2029}')
                }));
            }
            if random(3) == 0 {
                let size =
                    |most| std::num::NonZeroU16::new(u16::try_from(most + 1).unwrap()).unwrap();
                let (rows, cols) = (size(random(60)), size(random(200)));
                tab.terminal.parser.set_size(rows, cols);
            }
            if random(3) == 0 {
                tab.terminal
                    .scroll(i32::try_from(random(200)).unwrap() - 100);
            }
        }
        if round % 10 == 0 {
            terminal.frame(vec![]);
        }
    }
}
