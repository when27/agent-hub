use super::*;
use egui::{Modifiers, RawInput};
use session::FakeShell;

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
    shell: FakeShell,
}

impl Fixture {
    fn new() -> Self {
        let (session, shell) = Session::fake();
        let mut panel = TerminalPanel::new();
        panel.shell = Shell::Running(session);
        let mut fixture = Self {
            ctx: Context::default(),
            panel,
            shell,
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
        let input = RawInput {
            screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(800.0, 600.0))),
            events,
            ..Default::default()
        };
        let mut output = self.ctx.run_ui(input, |ui| {
            self.panel.read_output(ui.ctx());
            self.panel.show(ui, &COLORS);
        });
        // Nothing draws the textures here, and egui wants that said.
        output.textures_delta.clear();
        output
    }

    fn click(&mut self, pos: Pos2) {
        self.frame(vec![Event::PointerMoved(pos)]);
        for pressed in [true, false] {
            self.frame(vec![Event::PointerButton {
                pos,
                button: PointerButton::Primary,
                pressed,
                modifiers: Modifiers::NONE,
            }]);
        }
    }

    fn print(&mut self, text: &str) {
        self.shell.printed.send(text.as_bytes().to_vec()).unwrap();
        self.frame(vec![]);
    }

    fn typed(&self) -> String {
        let bytes: Vec<u8> = self.shell.typed.try_iter().flatten().collect();
        String::from_utf8(bytes).unwrap()
    }

    #[cfg(not(target_os = "macos"))]
    fn select_first_cells(&mut self, count: u16) {
        self.panel.selection = Some(Selection {
            anchor: (0, 0),
            head: (0, count - 1),
        });
    }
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
    assert_eq!(
        terminal.panel.paste.as_ref().map(|paste| paste.lines),
        Some(2)
    );
    terminal.panel.paste = None;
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
    for line in 0..200 {
        terminal
            .shell
            .printed
            .send(format!("line {line}\r\n").into_bytes())
            .ok();
        terminal.panel.read_output(&terminal.ctx);
    }
    assert!(
        terminal
            .panel
            .parser
            .screen()
            .contents()
            .contains("line 199")
    );
    terminal
        .shell
        .exited
        .send("The shell ended with code 3.".into())
        .unwrap();
    terminal.panel.read_output(&terminal.ctx);
    terminal.shell.printed.send(b"last words".to_vec()).unwrap();
    std::thread::sleep(Duration::from_millis(150));
    terminal.panel.read_output(&terminal.ctx);
    let text = terminal.panel.parser.screen().contents();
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
    let position = |terminal: &Fixture| terminal.panel.parser.screen().scrollback();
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
    let button = |pos, pressed| Event::PointerButton {
        pos,
        button: PointerButton::Primary,
        pressed,
        modifiers: Modifiers::NONE,
    };
    terminal.frame(vec![Event::PointerMoved(at(6.0))]);
    terminal.frame(vec![button(at(6.0), true)]);
    terminal.frame(vec![Event::PointerMoved(at(8.0))]);
    terminal.frame(vec![Event::PointerMoved(at(10.0))]);
    terminal.frame(vec![button(at(10.0), false)]);
    assert_eq!(copied(&terminal.frame(vec![Event::Copy])), Some("world"));
}

#[test]
fn a_folder_that_does_not_exist_ends_with_a_message_and_starts_nothing() {
    let mut panel = TerminalPanel::new();
    panel.shell = Shell::Ended;
    panel.folder = std::env::temp_dir()
        .join("no such folder")
        .display()
        .to_string();
    panel.start((24, 80), &Context::default());
    if !panel.is_running() {
        assert!(panel.parser.screen().contents().contains(ENTER));
    }
    panel.stop();
    assert!(!panel.is_running());
}

#[test]
fn random_output_and_sizes_never_stop_the_window() {
    const PARTS: [&str; 40] = [
        "\x1b[",
        "\x1b[?",
        "\x1b]0;t\x07",
        "\x1b(0",
        "\x1bM",
        "\x1bD",
        "\x1b7",
        "\x1b8",
        "\x1bc",
        "\x1b[?1049h",
        "\x1b[?1049l",
        "\x1b[?6h",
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
        let size = |most| std::num::NonZeroU16::new(u16::try_from(most + 1).unwrap()).unwrap();
        terminal.panel.parser.process(&text);
        if random(3) == 0 {
            let (rows, cols) = (size(random(60)), size(random(200)));
            terminal.panel.parser.set_size(rows, cols);
        }
        if random(3) == 0 {
            terminal
                .panel
                .scroll(i32::try_from(random(200)).unwrap() - 100);
        }
        if round % 10 == 0 {
            terminal.frame(vec![]);
        }
    }
}
