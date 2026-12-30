//! What the window does with the hub behind it: menus, programs, the terminal and the marks of cards.

use super::Window;
use super::sidebar::WIDTH as SIDEBAR_WIDTH;
use super::tests::context;
use super::theme::Look;
use crate::client::{ClientCommand, ClientEvent, Request};
use crate::shell::app::ShellApp;
use crate::shell::tests::*;
use crate::shell::{sidebar, terminal};
use crate::test_support::{collect_text_positions, collect_texts};
use eframe::egui;
use hub_protocol::*;

fn window_with_terminal(
    focused: bool,
    running: bool,
) -> (Window, FakeTerminalStateRef, TestCommands) {
    let (app, state, commands) = app_with_terminal(focused, running);
    (Window::new(app), state, commands)
}

/// The square for yellow in the row of colours of an open menu.
fn yellow_button_center(window: &mut Window, ctx: &egui::Context, time: &mut f64) -> egui::Pos2 {
    let yellow = Look::of(egui::Theme::Light).palette().mark_yellow;
    let output = next_frame(window, ctx, time, Vec::new());
    let is_swatch =
        |rect: &egui::epaint::RectShape| rect.fill == yellow && rect.rect.width() == 18.0;
    let swatches = output
        .shapes
        .iter()
        .filter_map(|clipped| match &clipped.shape {
            egui::Shape::Rect(rect) if is_swatch(rect) => Some(rect.rect.center()),
            _ => None,
        });
    let centers: Vec<_> = swatches.collect();
    output.drop_without_applying_deltas();
    assert_eq!(centers.len(), 1, "{centers:?}");
    centers[0]
}

fn run_app_frame(
    window: &mut Window,
    ctx: &egui::Context,
    time: f64,
    events: Vec<egui::Event>,
) -> egui::FullOutput {
    run_app_frame_of_height(window, ctx, time, events, 700.0)
}

fn run_app_frame_of_height(
    window: &mut Window,
    ctx: &egui::Context,
    time: f64,
    events: Vec<egui::Event>,
    height: f32,
) -> egui::FullOutput {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(1000.0, height),
        )),
        time: Some(time),
        predicted_dt: 0.1,
        events,
        ..Default::default()
    };
    ctx.run_ui(input, |ui| {
        window.tick(ui.ctx(), time * 1000.0);
        window.show(ui, time * 1000.0);
    })
}

fn chrome_viewport_commands(output: &egui::FullOutput) -> Vec<egui::ViewportCommand> {
    output
        .viewport_output
        .get(&egui::ViewportId::ROOT)
        .map(|out| {
            out.commands
                .iter()
                .filter(|command| {
                    matches!(
                        command,
                        egui::ViewportCommand::StartDrag | egui::ViewportCommand::BeginResize(_)
                    )
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn press_for_chrome_commands(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    pos: egui::Pos2,
) -> Vec<egui::ViewportCommand> {
    next_frame(window, ctx, time, vec![egui::Event::PointerMoved(pos)])
        .drop_without_applying_deltas();
    let output = next_frame(window, ctx, time, vec![pointer_button(pos, true)]);
    let commands = chrome_viewport_commands(&output);
    output.drop_without_applying_deltas();
    next_frame(window, ctx, time, vec![pointer_button(pos, false)]).drop_without_applying_deltas();
    commands
}

fn program_menu_app() -> (Window, TestCommands) {
    let (handle, mut commands) = crate::client::test_handle();
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    send_message(&mut window.app, hello_message());
    send_message(
        &mut window.app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "deepseek",
                "deepseek.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    send_message(&mut window.app, StreamMessage::Synced);
    while commands.try_recv().is_ok() {}
    (window, commands)
}

fn take_requested_commands(commands: &mut TestCommands) -> Vec<Request> {
    let mut requested = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requested.push(request);
        }
    }
    requested
}

fn click_app_exact(window: &mut Window, ctx: &egui::Context, time: &mut f64, exact: &str) {
    let mut positions = Vec::new();
    for _ in 0..2 {
        let output = run_app_frame_of_height(window, ctx, *time, Vec::new(), 3000.0);
        positions.clear();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        *time += 0.1;
    }
    let pos = positions
        .iter()
        .find(|(text, _)| text == exact)
        .map(|(_, rect)| rect.center())
        .unwrap_or_else(|| {
            panic!(
                "missing {exact:?}; rendered: {:?}",
                positions
                    .iter()
                    .map(|(text, _)| text.as_str())
                    .collect::<Vec<_>>()
            )
        });
    let output = run_app_frame_of_height(
        window,
        ctx,
        *time,
        vec![egui::Event::PointerMoved(pos)],
        3000.0,
    );
    output.drop_without_applying_deltas();
    *time += 0.1;
    let output =
        run_app_frame_of_height(window, ctx, *time, vec![pointer_button(pos, true)], 3000.0);
    output.drop_without_applying_deltas();
    *time += 0.1;
    let output =
        run_app_frame_of_height(window, ctx, *time, vec![pointer_button(pos, false)], 3000.0);
    output.drop_without_applying_deltas();
    *time += 0.1;
}

fn secondary_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Secondary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn next_frame(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    events: Vec<egui::Event>,
) -> egui::FullOutput {
    let output = run_app_frame(window, ctx, *time, events);
    *time += 0.1;
    output
}

fn frame_text_centers(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
) -> Vec<(String, egui::Pos2)> {
    let output = next_frame(window, ctx, time, Vec::new());
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        collect_text_positions(&clipped.shape, &mut positions);
    }
    output.drop_without_applying_deltas();
    positions
        .into_iter()
        .map(|(text, rect)| (text, rect.center()))
        .collect()
}

fn find_text_center(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> egui::Pos2 {
    let positions = frame_text_centers(window, ctx, time);
    positions
        .iter()
        .find(|(text, _)| text == exact)
        .map(|(_, pos)| *pos)
        .unwrap_or_else(|| {
            panic!(
                "missing {exact:?}; rendered: {:?}",
                positions
                    .iter()
                    .map(|(text, _)| text.as_str())
                    .collect::<Vec<_>>()
            )
        })
}

/// Where a text of a card is, when it can be seen: not the same words in the sidebar or in the details.
fn canvas_text_rect(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> Option<egui::Rect> {
    let output = next_frame(window, ctx, time, Vec::new());
    let mut positions = Vec::new();
    for clipped in &output.shapes {
        // The canvas begins where the sidebar ends, and nothing else that is cut off there does.
        if (clipped.clip_rect.left() - SIDEBAR_WIDTH).abs() < 2.0 {
            let mut placed = Vec::new();
            collect_text_positions(&clipped.shape, &mut placed);
            placed.retain(|(_, rect)| clipped.clip_rect.contains_rect(*rect));
            positions.append(&mut placed);
        }
    }
    output.drop_without_applying_deltas();
    let mut found = positions.into_iter().filter(|(text, _)| text == exact);
    found.next().map(|(_, rect)| rect)
}

fn find_canvas_text_rect(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> egui::Rect {
    canvas_text_rect(window, ctx, time, exact)
        .unwrap_or_else(|| panic!("missing canvas text {exact:?}"))
}

fn click_at(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    pos: egui::Pos2,
) -> Vec<egui::OutputCommand> {
    next_frame(window, ctx, time, vec![egui::Event::PointerMoved(pos)])
        .drop_without_applying_deltas();
    next_frame(window, ctx, time, vec![pointer_button(pos, true)]).drop_without_applying_deltas();
    let output = next_frame(window, ctx, time, vec![pointer_button(pos, false)]);
    let commands = output.platform_output.commands.clone();
    output.drop_without_applying_deltas();
    commands
}

fn click_text(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
    exact: &str,
) -> Vec<egui::OutputCommand> {
    let pos = find_text_center(window, ctx, time, exact);
    click_at(window, ctx, time, pos)
}

fn right_click_at(window: &mut Window, ctx: &egui::Context, time: &mut f64, pos: egui::Pos2) {
    next_frame(window, ctx, time, vec![egui::Event::PointerMoved(pos)])
        .drop_without_applying_deltas();
    next_frame(window, ctx, time, vec![secondary_button(pos, true)]).drop_without_applying_deltas();
    next_frame(window, ctx, time, vec![secondary_button(pos, false)])
        .drop_without_applying_deltas();
    next_frame(window, ctx, time, Vec::new()).drop_without_applying_deltas();
}

fn right_click_text(window: &mut Window, ctx: &egui::Context, time: &mut f64, exact: &str) {
    let pos = find_text_center(window, ctx, time, exact);
    right_click_at(window, ctx, time, pos);
}

fn right_click_card(window: &mut Window, ctx: &egui::Context, time: &mut f64, title: &str) {
    let pos = find_canvas_text_rect(window, ctx, time, title).center();
    right_click_at(window, ctx, time, pos);
}

fn menu_texts(window: &mut Window, ctx: &egui::Context, time: &mut f64) -> Vec<String> {
    frame_text_centers(window, ctx, time)
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}

fn copy_text(commands: &[egui::OutputCommand]) -> String {
    commands
        .iter()
        .find_map(|command| match command {
            egui::OutputCommand::CopyText(text) => Some(text.clone()),
            _ => None,
        })
        .expect("clipboard text")
}

fn menu_app() -> (Window, tokio::sync::mpsc::UnboundedReceiver<ClientCommand>) {
    cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
        change_with_items("c1", "Running helper", 1000.0, vec![], None),
    ])
}

fn cards_app(
    messages: Vec<StreamMessage>,
) -> (Window, tokio::sync::mpsc::UnboundedReceiver<ClientCommand>) {
    let (handle, commands) = crate::client::test_handle();
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    send_message(&mut window.app, hello_message());
    for message in messages {
        send_message(&mut window.app, message);
    }
    send_message(
        &mut window.app,
        StreamMessage::parse_line(
            r#"{"type":"settings","settings":{"show":"all","theme":"light"}}"#,
            0.0,
        )
        .expect("settings"),
    );
    send_message(&mut window.app, StreamMessage::Synced);
    (window, commands)
}

fn role_change(
    id: &str,
    session: &str,
    title: &str,
    role: Role,
    started: f64,
    finished: bool,
) -> StreamMessage {
    let mut info = info_patch(title, role, Some(false), started);
    info.session = Some(Some(session.to_owned()));
    let end = finished.then(|| EndRecord {
        status: EndStatus::Done,
        at: started + 500.0,
        answer: "Finished.".to_owned(),
        error: String::new(),
    });
    StreamMessage::Change(Box::new(CallChange {
        id: id.to_owned(),
        reset: false,
        info: Some(info),
        doing: None,
        items: Vec::new(),
        end,
    }))
}

fn session_with_status(key: &str, prompt: &str, status: SessionStatus) -> StreamMessage {
    let mut message = session_message(key, "claude", "Claude Code", Some(prompt), 2.0);
    if let StreamMessage::Session(record) = &mut message {
        record.status = status;
    }
    message
}

#[test]
fn app_selects_process_opens_inspector_and_clears_when_it_disappears() {
    let mut window = Window::new(ui_test_app());
    // Keep only the chat-free program so its description lives in the program list, not a card.
    send_message(
        &mut window.app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "4200");
    assert_lacks(&texts, "Building the canvas UI");
    time += 0.1;
    run_app_frame(&mut window, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;

    window.app.test_select("process:mcp:4200");
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_has(&texts, "AI program");
    assert_has(&texts, "Building the canvas UI");
    assert_lacks(&texts, "Steps");
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));

    // Activity refresh keeps the inspector and selection.
    send_message(
        &mut window.app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Refining the inspector",
            )],
        ),
    );
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));
    assert_has(&texts, "Refining the inspector");

    // The process disappearing closes the inspector and drops the selection.
    send_message(
        &mut window.app,
        process_message(ProcessState::Ready, vec![]),
    );
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    assert_eq!(window.app.test_selected(), None);
    assert_lacks(&texts, "Process ID");
}

#[test]
fn open_program_from_another_view_selects_and_opens_the_inspector() {
    let (handle, _commands) = crate::client::test_handle();
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    send_message(&mut window.app, hello_message());
    send_message(
        &mut window.app,
        process_message(
            ProcessState::Ready,
            vec![sidebar_process(
                "mcp:4200",
                Some(4200),
                "claude",
                "claude.exe",
                ProcessSource::Mcp,
                ProcessStatus::Working,
                "Building the canvas UI",
            )],
        ),
    );
    send_message(&mut window.app, StreamMessage::Synced);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..2 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    window.app.test_navigate(sidebar::View::Settings);
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(window.app.test_page(), sidebar::View::Settings);

    click_text(&mut window, &ctx, &mut time, "Claude Code");
    assert_eq!(window.app.test_page(), sidebar::View::Canvas);
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "AI program");
    assert_has(&texts, "Building the canvas UI");
}

#[test]
fn program_menu_also_opens_while_another_view_is_shown() {
    let (mut window, _commands) = program_menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    window.app.test_navigate(sidebar::View::Settings);
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(window.app.test_page(), sidebar::View::Settings);
    right_click_text(&mut window, &ctx, &mut time, "4200");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Open details");
    assert_has(&texts, "Copy process ID");
    assert_eq!(window.app.test_page(), sidebar::View::Settings);
    assert!(window.app.test_program_menu_open());
}

#[test]
fn program_menu_choices_open_copy_and_update() {
    let (mut window, mut commands) = program_menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }

    right_click_text(&mut window, &ctx, &mut time, "4200");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    for needle in ["Open details", "Copy process ID", "Update DeepSeek Harness"] {
        assert_has(&texts, needle);
    }

    let output = click_text(&mut window, &ctx, &mut time, "Copy process ID");
    assert_eq!(copy_text(&output), "4200");
    assert_eq!(window.app.test_note(), Some("Copied."));

    right_click_text(&mut window, &ctx, &mut time, "4200");
    click_text(&mut window, &ctx, &mut time, "Open details");
    assert_eq!(window.app.test_page(), sidebar::View::Canvas);
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_has(&texts, "AI program");
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(sidebar::program_row_id("process:mcp:4200")),
        "focus returns to the row after a menu choice"
    );

    right_click_text(&mut window, &ctx, &mut time, "4200");
    click_text(&mut window, &ctx, &mut time, "Update DeepSeek Harness");
    assert_eq!(window.app.test_note(), Some("Updating DeepSeek Harness…"));
    assert_eq!(window.app.busy(), None);
    let requested = take_requested_commands(&mut commands);
    assert_eq!(requested, vec![Request::ClientUpdate("deepseek")]);
}

#[test]
fn program_menu_closes_when_its_program_disappears() {
    let (mut window, _commands) = program_menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut window, &ctx, &mut time, "4200");
    assert!(window.app.test_program_menu_open());
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Open details");

    send_message(
        &mut window.app,
        process_message(ProcessState::Ready, vec![]),
    );
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert!(!window.app.test_program_menu_open());
    assert_lacks(&texts, "Open details");
}

#[test]
fn escape_closes_the_program_menu_but_not_the_inspector() {
    let (mut window, _commands) = program_menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    window.app.test_select("process:mcp:4200");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "AI program");

    right_click_text(&mut window, &ctx, &mut time, "4200");
    assert!(window.app.test_program_menu_open());
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(!window.app.test_program_menu_open());
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_has(&texts, "AI program");
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(sidebar::program_row_id("process:mcp:4200")),
        "focus returns to the row after Escape"
    );
}

#[test]
fn tab_closes_the_program_menu_and_keeps_the_focus_on_its_row() {
    for modifiers in [egui::Modifiers::NONE, egui::Modifiers::SHIFT] {
        let (mut window, _commands) = program_menu_app();
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        right_click_text(&mut window, &ctx, &mut time, "4200");
        assert!(window.app.test_program_menu_open());
        let tab = vec![key_press(egui::Key::Tab, modifiers)];
        next_frame(&mut window, &ctx, &mut time, tab).drop_without_applying_deltas();
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        assert!(!window.app.test_program_menu_open());
        assert_eq!(
            ctx.memory(|memory| memory.focused()),
            Some(sidebar::program_row_id("process:mcp:4200")),
            "{modifiers:?}"
        );
    }
}

#[test]
fn the_program_menu_closes_when_its_row_moves_or_the_window_loses_the_focus() {
    let wheel = egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, -20.0),
        source: egui::MouseWheelSource::Wheel,
        phase: egui::TouchPhase::Move,
        modifiers: egui::Modifiers::NONE,
    };
    for event in [wheel, egui::Event::WindowFocused(false)] {
        let (mut window, _commands) = program_menu_app();
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        right_click_text(&mut window, &ctx, &mut time, "4200");
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        assert!(
            window.app.test_program_menu_open(),
            "it stays open by itself"
        );
        next_frame(&mut window, &ctx, &mut time, vec![event.clone()])
            .drop_without_applying_deltas();
        assert!(!window.app.test_program_menu_open(), "{event:?}");
    }
}

#[test]
fn program_menu_keeps_shortcuts_and_canvas_keys_quiet() {
    let (mut window, _commands) = program_menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    assert_eq!(window.app.shown_mode(), ShowMode::Task);
    right_click_text(&mut window, &ctx, &mut time, "4200");
    assert!(window.app.test_program_menu_open());

    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Num3, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert_eq!(window.app.shown_mode(), ShowMode::Task);
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    assert!(!window.shortcuts.is_open());
    assert!(window.app.test_program_menu_open());

    window.app.test_select("process:mcp:4200");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(!window.app.test_program_menu_open());
    assert_eq!(window.app.test_selected(), Some("process:mcp:4200"));
}

#[test]
fn terminal_page_opens_from_the_sidebar_keeps_running_and_returns_to_canvas() {
    let (mut window, state, mut commands) = window_with_terminal(false, false);
    send_message(
        &mut window.app,
        StreamMessage::parse_line(r#"{"type":"settings","settings":{"theme":"light"}}"#, 0.0)
            .expect("settings message"),
    );
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_page(), sidebar::View::Canvas);
    assert_has(&texts, "Terminal");
    assert_eq!(state.lock().unwrap().show_calls, 0);

    click_app_exact(&mut window, &ctx, &mut time, "Terminal");
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(window.app.test_page(), sidebar::View::Terminal);
    {
        let state = state.lock().unwrap();
        assert!(
            state.show_calls >= 1,
            "the terminal page must draw the panel"
        );
        assert_eq!(
            state.colors,
            Some(terminal::colors(&Look::of(egui::Theme::Light).palette()))
        );
        assert_eq!(state.stop_calls, 0);
    }

    // Looking at another page hides the terminal but leaves it running.
    window.app.test_navigate(sidebar::View::Settings);
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_page(), sidebar::View::Settings);
    {
        let state = state.lock().unwrap();
        assert_eq!(state.stop_calls, 0);
    }
    let (shown_before, read_before) = {
        let state = state.lock().unwrap();
        (state.show_calls, state.read_calls)
    };
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    {
        let state = state.lock().unwrap();
        assert_eq!(state.show_calls, shown_before);
        assert!(
            state.read_calls > read_before,
            "a hidden terminal must keep reading"
        );
    }

    // Ctrl+` opens the terminal again and a second press returns to the canvas.
    let output = run_app_frame(
        &mut window,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_page(), sidebar::View::Terminal);
    let output = run_app_frame(
        &mut window,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_page(), sidebar::View::Canvas);

    // The same shortcut leaves the terminal even while it has the keyboard.
    state.lock().unwrap().focused = true;
    window.app.test_navigate(sidebar::View::Terminal);
    let output = run_app_frame(
        &mut window,
        &ctx,
        time,
        vec![key_press(egui::Key::Backtick, egui::Modifiers::COMMAND)],
    );
    output.drop_without_applying_deltas();
    time += 0.1;
    assert_eq!(window.app.test_page(), sidebar::View::Canvas);
    assert_eq!(state.lock().unwrap().stop_calls, 0);

    // A hidden terminal does not leave its focus blocking the other pages' shortcuts.
    let output = run_app_frame(
        &mut window,
        &ctx,
        time,
        vec![key_press(egui::Key::P, egui::Modifiers::NONE)],
    );
    output.drop_without_applying_deltas();
    assert_eq!(window.app.test_page(), sidebar::View::Presets);
    let _ = take_requested_commands(&mut commands);
}

#[test]
fn terminal_focus_stops_sidebar_shortcuts_in_the_app() {
    let (mut window, state, _commands) = window_with_terminal(true, false);
    state.lock().unwrap().focused = true;
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    run_app_frame(&mut window, &ctx, time, Vec::new()).drop_without_applying_deltas();
    time += 0.1;
    window.app.test_select("call:c1");
    window.app.test_navigate(sidebar::View::Terminal);
    for event in [
        key_press(egui::Key::P, egui::Modifiers::NONE),
        key_press(egui::Key::Questionmark, egui::Modifiers::SHIFT),
        key_press(egui::Key::Escape, egui::Modifiers::NONE),
        key_press(egui::Key::B, egui::Modifiers::COMMAND),
    ] {
        let output = run_app_frame(&mut window, &ctx, time, vec![event]);
        output.drop_without_applying_deltas();
        time += 0.1;
    }
    assert_eq!(window.app.test_page(), sidebar::View::Terminal);
    assert!(!window.shortcuts.is_open());
    assert_eq!(window.app.test_selected(), Some("call:c1"));
}

#[test]
fn update_and_restart_warn_first_while_the_terminal_runs() {
    for (request, busy) in [(Request::Update, "update"), (Request::Restart, "restart")] {
        let (mut window, state, mut commands) = window_with_terminal(false, true);
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        run_app_frame(&mut window, &ctx, time, Vec::new()).drop_without_applying_deltas();
        time += 0.1;
        let _ = take_requested_commands(&mut commands);

        window.app.request(request.clone());
        assert!(window.app.test_is_leaving_asked());
        assert_eq!(window.app.busy(), None);
        // The first frame only measures the dialog.
        run_app_frame(&mut window, &ctx, time, Vec::new()).drop_without_applying_deltas();
        time += 0.1;
        let output = run_app_frame(&mut window, &ctx, time, Vec::new());
        let mut texts = Vec::new();
        for clipped in &output.shapes {
            collect_texts(&clipped.shape, &mut texts);
        }
        output.drop_without_applying_deltas();
        time += 0.1;
        assert_has(
            &texts,
            "The terminal is still open. Its programs end when Harness Hub restarts.",
        );
        assert_has(&texts, "Continue");
        assert_has(&texts, "Cancel");
        assert!(take_requested_commands(&mut commands).is_empty());

        click_app_exact(&mut window, &ctx, &mut time, "Cancel");
        assert!(!window.app.test_is_leaving_asked());
        assert!(state.lock().unwrap().running);
        assert_eq!(state.lock().unwrap().stop_calls, 0);
        assert!(take_requested_commands(&mut commands).is_empty());

        window.app.request(request.clone());
        assert!(window.app.test_is_leaving_asked());
        click_app_exact(&mut window, &ctx, &mut time, "Continue");
        assert!(!window.app.test_is_leaving_asked());
        assert!(!state.lock().unwrap().running);
        assert_eq!(state.lock().unwrap().stop_calls, 1);
        assert_eq!(window.app.busy(), Some(busy));
        assert_eq!(take_requested_commands(&mut commands), vec![request]);
    }
}

fn unsaved_skill() -> super::skills::model::Dropped {
    super::skills::model::Dropped {
        name: "notes".to_owned(),
        text: "Some notes".to_owned(),
        ..Default::default()
    }
}

/// A frame in which the user closes the window, and what the window tells the system.
fn close_window(
    window: &mut Window,
    ctx: &egui::Context,
    time: &mut f64,
) -> Vec<egui::ViewportCommand> {
    let info = egui::ViewportInfo {
        events: vec![egui::ViewportEvent::Close],
        ..Default::default()
    };
    let input = egui::RawInput {
        viewports: std::iter::once((egui::ViewportId::ROOT, info)).collect(),
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(1000.0, 700.0),
        )),
        time: Some(*time),
        ..Default::default()
    };
    *time += 0.1;
    let output = ctx.run_ui(input, |ui| window.app.look_after_window(ui.ctx()));
    let commands = output.viewport_output[&egui::ViewportId::ROOT]
        .commands
        .clone();
    output.drop_without_applying_deltas();
    commands
}

#[test]
fn closing_the_window_asks_first_while_a_skill_is_not_saved() {
    let (mut window, state, _commands) = window_with_terminal(false, true);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    window.app.skills.add_draft(unsaved_skill());

    let commands = close_window(&mut window, &ctx, &mut time);
    assert!(commands.contains(&egui::ViewportCommand::CancelClose));
    assert!(!commands.contains(&egui::ViewportCommand::Visible(false)));
    assert_eq!(state.lock().unwrap().stop_calls, 0, "the terminal goes on");
    click_app_exact(&mut window, &ctx, &mut time, "Cancel");
    assert!(!window.app.test_is_leaving_asked());
    assert!(window.app.skills.has_unsaved(), "the text is still there");

    let commands = close_window(&mut window, &ctx, &mut time);
    assert!(commands.contains(&egui::ViewportCommand::CancelClose));
    let texts = frame_text_centers(&mut window, &ctx, &mut time);
    let texts: Vec<_> = texts.into_iter().map(|(text, _)| text).collect();
    assert_has(
        &texts,
        "A skill has changes that aren't saved. They're lost when you close the window.",
    );
    click_app_exact(&mut window, &ctx, &mut time, "Continue");
    let commands = close_window(&mut window, &ctx, &mut time);
    assert!(!commands.contains(&egui::ViewportCommand::CancelClose));
    assert!(commands.contains(&egui::ViewportCommand::Visible(false)));
    assert_eq!(state.lock().unwrap().stop_calls, 1);
}

#[test]
fn a_hub_that_ends_closes_the_window_without_a_question() {
    let (mut window, _state, _commands) = window_with_terminal(false, false);
    let ctx = context(egui::Theme::Light);
    window.app.skills.add_draft(unsaved_skill());
    window.app.handle_event(ClientEvent::Close, 0.0);
    let commands = close_window(&mut window, &ctx, &mut 0.0);
    assert!(!commands.contains(&egui::ViewportCommand::CancelClose));
}

#[test]
fn a_second_update_asks_nothing_while_one_is_under_way() {
    let (mut window, state, _commands) = window_with_terminal(false, false);
    window.app.request(Request::Restart);
    window.app.skills.add_draft(unsaved_skill());
    window.app.request(Request::Update);
    assert!(!window.app.test_is_leaving_asked());
    assert_eq!(state.lock().unwrap().stop_calls, 0);
}

#[test]
fn a_list_that_could_not_be_read_can_be_asked_for_again() {
    for (page, request) in [
        ("Plugins", Request::Plugins(false)),
        ("Skills", Request::Skills),
        ("Tools", Request::Tools),
        ("Indexes", Request::Indexes),
    ] {
        let (mut window, _state, mut commands) = window_with_terminal(false, false);
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        click_app_exact(&mut window, &ctx, &mut time, page);
        assert!(take_requested_commands(&mut commands).contains(&request));
        let result = Err("No answer.".to_owned());
        window.app.handle_event(
            ClientEvent::Response {
                request: request.clone(),
                result,
            },
            0.0,
        );
        let texts = frame_text_centers(&mut window, &ctx, &mut time);
        let texts: Vec<_> = texts.into_iter().map(|(text, _)| text).collect();
        let problem = format!("Could not list the {}: No answer.", page.to_lowercase());
        assert_has(&texts, &problem);
        click_app_exact(&mut window, &ctx, &mut time, "Try again");
        let asked = take_requested_commands(&mut commands);
        assert!(
            asked
                .iter()
                .any(|asked| { std::mem::discriminant(asked) == std::mem::discriminant(&request) })
        );
    }
}

#[test]
fn opening_the_first_index_asks_for_its_map_once_and_speaks_the_legend() {
    let (handle, mut commands) = crate::client::test_handle();
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    let ctx = context(egui::Theme::Light);
    ctx.enable_accesskit();
    let mut time = 0.0;
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    click_app_exact(&mut window, &ctx, &mut time, "Indexes");
    let asked = take_requested_commands(&mut commands);
    assert!(asked.contains(&Request::Indexes), "{asked:?}");
    let answers = super::demo::indexes(0.0);
    let first_id = answers["list"]["indexes"][0]["id"]
        .as_str()
        .expect("the made-up index has an id")
        .to_owned();
    window.app.handle_event(
        ClientEvent::Response {
            request: Request::Indexes,
            result: Ok(answers["list"].clone()),
        },
        0.0,
    );
    for _ in 0..2 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    click_text(&mut window, &ctx, &mut time, "online-shop");
    let labels = |output: &egui::FullOutput| -> Vec<String> {
        output
            .platform_output
            .accesskit_update
            .as_ref()
            .map(|update| {
                update
                    .nodes
                    .iter()
                    .filter_map(|(_, node)| node.label().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut spoken = std::collections::BTreeSet::new();
    let mut requests = Vec::new();
    for _ in 0..4 {
        let output = next_frame(&mut window, &ctx, &mut time, Vec::new());
        spoken.extend(labels(&output));
        output.drop_without_applying_deltas();
        requests.extend(take_requested_commands(&mut commands));
    }
    let maps: Vec<String> = requests
        .iter()
        .filter_map(|request| match request {
            Request::IndexMap(id) => Some(id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(maps, vec![first_id.clone()], "{requests:?}");
    window.app.handle_event(
        ClientEvent::Response {
            request: Request::IndexMap(first_id),
            result: Ok(answers["map"].clone()),
        },
        0.0,
    );
    for _ in 0..3 {
        let output = next_frame(&mut window, &ctx, &mut time, Vec::new());
        spoken.extend(labels(&output));
        output.drop_without_applying_deltas();
        requests.extend(take_requested_commands(&mut commands));
    }
    let maps = requests.iter().filter_map(|request| match request {
        Request::IndexMap(_) => Some(()),
        _ => None,
    });
    assert_eq!(maps.count(), 1, "{requests:?}");
    for name in [
        "src/cart",
        "src/payment",
        "src/account",
        "tests",
        "docs",
        "src/search",
        "Everything else",
    ] {
        assert!(spoken.contains(name), "missing {name}: {spoken:?}");
    }
}

#[test]
fn closing_with_an_empty_new_skill_asks_nothing() {
    let (mut window, _state, _commands) = window_with_terminal(false, false);
    let ctx = context(egui::Theme::Light);
    window.app.skills.add_draft(Default::default());
    let commands = close_window(&mut window, &ctx, &mut 0.0);
    assert!(!commands.contains(&egui::ViewportCommand::CancelClose));
}

#[test]
fn a_restart_names_the_terminal_and_the_unsaved_skill_in_one_question() {
    for is_running in [false, true] {
        let (mut window, _state, mut commands) = window_with_terminal(false, is_running);
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        window.app.skills.add_draft(unsaved_skill());
        window.app.request(Request::Restart);
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        let texts = frame_text_centers(&mut window, &ctx, &mut time);
        let joined = texts
            .iter()
            .map(|(text, _)| text.as_str())
            .collect::<Vec<_>>()
            .join("|");
        assert!(
            joined.contains("They're lost when Harness Hub restarts."),
            "{joined}"
        );
        assert_eq!(
            joined.contains("The terminal is still open."),
            is_running,
            "{joined}"
        );
        if is_running {
            let terminal =
                "The terminal is still open. Its programs end when Harness Hub restarts.";
            let skill =
                "A skill has changes that aren't saved. They're lost when Harness Hub restarts.";
            let y_of = |wanted: &str| {
                texts
                    .iter()
                    .find(|(text, _)| text == wanted)
                    .map(|(_, pos)| pos.y)
                    .unwrap_or_else(|| panic!("missing {wanted:?} in {joined}"))
            };
            let terminal_y = y_of(terminal);
            let skill_y = y_of(skill);
            assert!(
                skill_y > terminal_y + 18.0,
                "the two warnings are two paragraphs: {terminal_y} and {skill_y}"
            );
        }
        assert!(!take_requested_commands(&mut commands).contains(&Request::Restart));
        click_app_exact(&mut window, &ctx, &mut time, "Continue");
        assert!(take_requested_commands(&mut commands).contains(&Request::Restart));
    }
}

#[test]
fn update_and_restart_skip_the_warning_when_no_terminal_runs() {
    let (mut window, state, mut commands) = window_with_terminal(false, false);
    let ctx = context(egui::Theme::Light);
    run_app_frame(&mut window, &ctx, 0.0, Vec::new()).drop_without_applying_deltas();
    let _ = take_requested_commands(&mut commands);
    window.app.request(Request::Restart);
    assert!(!window.app.test_is_leaving_asked());
    assert_eq!(window.app.busy(), Some("restart"));
    assert_eq!(
        take_requested_commands(&mut commands),
        vec![Request::Restart]
    );
    assert_eq!(state.lock().unwrap().stop_calls, 0);
}

#[test]
fn template_patch_goes_through_the_page_save_path() {
    let mut template_settings = serde_json::Map::new();
    template_settings.insert("preset".to_owned(), serde_json::json!("low"));
    for key in hub_protocol::RoleKey::ALL {
        template_settings.insert(key.setting_name().to_owned(), serde_json::Value::Null);
    }
    let pipeline = serde_json::json!({
        "templates": [{
            "id": "quick",
            "title": "Quick",
            "summary": "A small preset.",
            "preset": "low",
            "settings": template_settings
        }]
    });

    let (mut window, _state, mut commands) = window_with_terminal(false, false);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    window.app.test_navigate(sidebar::View::Presets);
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;
    window.app.handle_event(
        ClientEvent::Response {
            request: Request::Pipeline,
            result: Ok(pipeline),
        },
        0.0,
    );
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    output.drop_without_applying_deltas();
    time += 0.1;

    click_text(&mut window, &ctx, &mut time, "Templates");
    click_text(&mut window, &ctx, &mut time, "Quick");
    let mut saved = None;
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::SaveSettings { id, patch } = command {
            saved = Some((id, patch));
        }
    }
    let (id, patch) = saved.expect("template save command");
    let object = patch.as_object().expect("object patch");
    assert_eq!(object.len(), 13);
    assert_eq!(object.get("preset"), Some(&serde_json::json!("low")));
    for key in hub_protocol::RoleKey::ALL {
        assert!(
            object.contains_key(key.setting_name()),
            "missing {}",
            key.setting_name()
        );
    }

    window.app.handle_event(
        ClientEvent::SettingFailed {
            id,
            message: "Could not save setting.".to_owned(),
        },
        0.0,
    );
    let output = run_app_frame(&mut window, &ctx, time, Vec::new());
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    assert_has(&texts, "Could not save setting.");
}

#[test]
fn card_menu_pins_highlights_copies_updates_and_closes() {
    let (mut window, mut commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    while commands.try_recv().is_ok() {}

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    for needle in [
        "Open details",
        "Pin here",
        "Highlight",
        "Copy summary",
        "Update DeepSeek Harness",
        "Close card",
        "Hides this helper",
    ] {
        assert_has(&texts, needle);
    }

    click_text(&mut window, &ctx, &mut time, "Pin here");
    assert!(window.app.test_marks().pinned.contains("call:c1"));
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Unpin");
    assert_lacks(&texts, "Reset position");
    click_text(&mut window, &ctx, &mut time, "Unpin");
    assert!(!window.app.test_marks().pinned.contains("call:c1"));

    // Unpinning leaves the card where it is, so Reset position is offered until it is used.
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Pin here");
    assert_has(&texts, "Reset position");
    click_text(&mut window, &ctx, &mut time, "Reset position");
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Reset position");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();

    // Highlight sets a colour, and choosing the active colour again removes it.
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let yellow = yellow_button_center(&mut window, &ctx, &mut time);
    click_at(&mut window, &ctx, &mut time, yellow);
    assert_eq!(
        window.app.test_marks().colors.get("call:c1"),
        Some(&crate::state::cards::CardColor::Yellow)
    );
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let yellow = yellow_button_center(&mut window, &ctx, &mut time);
    click_at(&mut window, &ctx, &mut time, yellow);
    assert_eq!(window.app.test_marks().colors.get("call:c1"), None);

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let commands_out = click_text(&mut window, &ctx, &mut time, "Copy summary");
    let copied = copy_text(&commands_out);
    assert!(copied.starts_with("# Running helper"), "{copied}");
    assert!(copied.contains("- Role: "), "{copied}");
    assert_eq!(window.app.test_note(), Some("Copied."));

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    let commands_out = click_text(&mut window, &ctx, &mut time, "Copy folder path");
    assert_eq!(copy_text(&commands_out), "C:\\work\\project\\src");
    assert_eq!(window.app.test_note(), Some("Copied."));

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Update DeepSeek Harness");
    assert_eq!(window.app.test_note(), Some("Updating DeepSeek Harness…"));
    assert_eq!(window.app.busy(), None);
    let mut requested = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::Request(request) = command {
            requested.push(request);
        }
    }
    assert_eq!(requested, vec![Request::ClientUpdate("deepseek")]);
    window.app.handle_event(
        ClientEvent::Response {
            request: Request::ClientUpdate("deepseek"),
            result: Ok(serde_json::json!({ "ok": true, "message": "Updated DeepSeek Harness." })),
        },
        time * 1000.0,
    );
    assert_eq!(window.app.test_note(), Some("Updated DeepSeek Harness."));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Updated DeepSeek Harness.");
    window.app.handle_event(
        ClientEvent::Response {
            request: Request::ClientUpdate("deepseek"),
            result: Err("Another update is running.".to_owned()),
        },
        time * 1000.0,
    );
    assert_eq!(window.app.test_note(), Some("Another update is running."));

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    window.app.test_select("call:c1");
    click_text(&mut window, &ctx, &mut time, "Close card");
    assert!(window.app.test_marks().closed.contains_key("call:c1"));
    assert_eq!(window.app.test_selected(), None);
    assert_eq!(
        window.app.test_note(),
        Some("Card closed. Right-click the empty canvas to bring it back.")
    );
}

#[test]
fn canvas_menu_shows_closed_cards_and_clears_keeping_pinned_helpers() {
    let (mut window, mut commands) = menu_app();
    send_message(&mut window.app, finished_change("c2", "Old helper", 600.0));
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    while commands.try_recv().is_ok() {}

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Pin here");
    right_click_text(&mut window, &ctx, &mut time, "Old helper");
    click_text(&mut window, &ctx, &mut time, "Close card");
    assert!(window.app.test_marks().closed.contains_key("call:c2"));

    // An empty spot left of the tree below the filter bar.
    right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    for needle in [
        "Show the closed card",
        "Auto-arrange",
        "Fit to view",
        "Clear finished helpers",
    ] {
        assert_has(&texts, needle);
    }
    click_text(&mut window, &ctx, &mut time, "Clear finished helpers");
    let mut cleared = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::ClearFinished(keep) = command {
            cleared.push(keep);
        }
    }
    assert_eq!(cleared, vec![vec!["c1".to_owned()]]);

    right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
    assert_eq!(
        window.app.test_note(),
        Some("Card closed. Right-click the empty canvas to bring it back.")
    );
    click_text(&mut window, &ctx, &mut time, "Show the closed card");
    assert!(window.app.test_marks().closed.is_empty());
    assert_eq!(window.app.test_note(), None);
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Old helper");
}

#[test]
fn close_all_keeps_pinned_helpers_and_reopens_all_cards() {
    let (mut window, _commands) = cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("First chat"), 2.0),
        session_message("s2", "claude", "Claude Code", Some("Second chat"), 2.0),
        role_change(
            "c_pin",
            "s1",
            "Pinned helper",
            Role::Implementor,
            1000.0,
            true,
        ),
        role_change(
            "c_other",
            "s1",
            "Another helper",
            Role::Reader,
            1100.0,
            true,
        ),
        role_change("d1", "s2", "Second helper", Role::Reader, 1200.0, true),
    ]);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut window, &ctx, &mut time, "Pinned helper");
    click_text(&mut window, &ctx, &mut time, "Pin here");
    assert!(window.app.test_marks().pinned.contains("call:c_pin"));

    right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
    window.app.test_select("call:d1");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Close all cards");
    click_text(&mut window, &ctx, &mut time, "Close all cards");
    assert_eq!(
        window.app.test_note(),
        Some("Cards closed. Right-click the empty canvas to bring them back.")
    );
    assert_eq!(window.app.test_selected(), None);
    assert_eq!(
        window
            .app
            .test_marks()
            .closed
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        vec!["call:c_other".to_owned(), "session:s2".to_owned()]
    );
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in ["session:s1", "call:c_pin"] {
        assert!(
            window.app.test_node_rect(id).is_some(),
            "card {id} must stay"
        );
    }
    for id in ["call:c_other", "session:s2", "call:d1"] {
        assert!(
            window.app.test_node_rect(id).is_none(),
            "card {id} must close"
        );
    }

    right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Show 2 closed cards");
    click_text(&mut window, &ctx, &mut time, "Show 2 closed cards");
    assert!(window.app.test_marks().closed.is_empty());
    assert_eq!(window.app.test_note(), None);
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in [
        "session:s1",
        "call:c_pin",
        "call:c_other",
        "session:s2",
        "call:d1",
    ] {
        assert!(
            window.app.test_node_rect(id).is_some(),
            "card {id} must return"
        );
    }
}

#[test]
fn clear_closed_chats_hides_only_the_closed_chat() {
    let (mut window, _commands) = cards_app(vec![
        session_with_status("closed", "Closed chat", SessionStatus::Closed),
        session_with_status("idle", "Idle chat", SessionStatus::Idle),
        session_with_status("working", "Working chat", SessionStatus::Working),
    ]);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_at(
        &mut window,
        &ctx,
        &mut time,
        egui::pos2(SIDEBAR_WIDTH + 15.0, 600.0),
    );
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Clear closed chats");
    click_text(&mut window, &ctx, &mut time, "Clear closed chats");
    assert_eq!(
        window
            .app
            .test_marks()
            .closed
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        vec!["session:closed".to_owned()]
    );
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert!(window.app.test_node_rect("session:closed").is_none());
    assert!(window.app.test_node_rect("session:idle").is_some());
    assert!(window.app.test_node_rect("session:working").is_some());
}

#[test]
fn clear_finished_role_sends_only_that_roles_finished_helpers() {
    let (mut window, mut commands) = cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("Role chat"), 2.0),
        role_change("r1", "s1", "Finished reader", Role::Reader, 1000.0, true),
        role_change("r2", "s1", "Running reader", Role::Reader, 1100.0, false),
        role_change("r3", "s1", "Pinned reader", Role::Reader, 1200.0, true),
        role_change(
            "i1",
            "s1",
            "Finished writer",
            Role::Implementor,
            1300.0,
            true,
        ),
    ]);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_text(&mut window, &ctx, &mut time, "Pinned reader");
    click_text(&mut window, &ctx, &mut time, "Pin here");
    assert!(window.app.test_marks().pinned.contains("call:r3"));

    right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Clear finished readers");
    click_text(&mut window, &ctx, &mut time, "Clear finished readers");
    let mut cleared = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let ClientCommand::ClearHelpers(ids) = command {
            cleared.push(ids);
        }
    }
    assert_eq!(cleared, vec![vec!["r1".to_owned()]]);
    assert!(window.app.test_marks().closed.is_empty());
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    for id in ["session:s1", "call:r1", "call:r2", "call:r3", "call:i1"] {
        assert!(
            window.app.test_node_rect(id).is_some(),
            "card {id} must stay"
        );
    }
}

#[test]
fn choosing_a_closed_chat_in_the_sidebar_brings_its_card_back() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_card(&mut window, &ctx, &mut time, "Fix the bug");
    click_text(&mut window, &ctx, &mut time, "Close card");
    assert!(window.app.test_marks().closed.contains_key("session:s1"));
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert!(window.app.test_node_rect("session:s1").is_none());

    click_text(&mut window, &ctx, &mut time, "Fix the bug");
    assert!(!window.app.test_marks().closed.contains_key("session:s1"));
    find_canvas_text_rect(&mut window, &ctx, &mut time, "Fix the bug");
}

#[test]
fn a_new_prompt_brings_a_closed_chat_back() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_card(&mut window, &ctx, &mut time, "Fix the bug");
    click_text(&mut window, &ctx, &mut time, "Close card");
    assert!(window.app.test_marks().closed.contains_key("session:s1"));
    send_message(
        &mut window.app,
        session_message("s1", "claude", "Claude Code", Some("Next task"), 3.0),
    );
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    assert!(!window.app.test_marks().closed.contains_key("session:s1"));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Next task");
}

#[test]
fn putting_a_card_back_from_its_details_also_unpins_it() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Pin here");
    assert!(window.app.test_marks().pinned.contains("call:c1"));

    window.app.test_select("call:c1");
    click_text(&mut window, &ctx, &mut time, super::icon::RESET.glyph);
    assert!(
        !window.app.test_marks().pinned.contains("call:c1"),
        "putting the card back must also unpin it"
    );
}

#[test]
fn a_pinned_card_stays_held_when_auto_arrange_runs_in_the_next_frame() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    let initial = window.app.test_node_rect("call:c1").expect("call rect");
    let start = find_text_center(&mut window, &ctx, &mut time, "Running helper");
    let target = start + egui::vec2(160.0, 90.0);
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(start)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![pointer_button(start, true)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(start + egui::vec2(30.0, 20.0))],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![egui::Event::PointerMoved(target)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![pointer_button(target, false)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let dragged = window.app.test_node_rect("call:c1").expect("dragged rect");
    assert_ne!(dragged, initial, "the drag must move the card");

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Pin here");
    assert!(window.app.test_marks().pinned.contains("call:c1"));
    let held = window.app.test_node_rect("call:c1").expect("held rect");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::A, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert_eq!(
        window.app.test_node_rect("call:c1"),
        Some(held),
        "auto-arrange must keep a pinned card where it is"
    );

    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Unpin");
    assert!(!window.app.test_marks().pinned.contains("call:c1"));
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::A, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    let arranged = window.app.test_node_rect("call:c1").expect("arranged rect");
    assert_ne!(arranged, held, "after Unpin auto-arrange lets the card go");
    assert_eq!(arranged, initial);
}

#[test]
fn a_chat_inspector_in_show_all_still_lists_a_closed_helper() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_card(&mut window, &ctx, &mut time, "Running helper");
    click_text(&mut window, &ctx, &mut time, "Close card");
    assert!(window.app.test_marks().closed.contains_key("call:c1"));

    window.app.test_select("session:s1");
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Helpers");
    assert_has(&texts, "Running helper");
}

#[test]
fn keyboard_card_menu_pins_and_returns_focus_on_escape_and_tab() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    window.app.test_focus_node("call:c1");
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let node_focus = ctx.memory(|memory| memory.focused()).expect("node focus");

    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Open details");
    assert_has(&texts, "Pin here");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::ArrowDown, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Enter, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    assert!(window.app.test_marks().pinned.contains("call:c1"));
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(
        ctx.memory(|memory| memory.focused()),
        Some(node_focus),
        "the card gets its focus back after the menu choice"
    );
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");

    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Unpin");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Escape, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(node_focus));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");

    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_has(&texts, "Open details");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(node_focus));
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
}

#[test]
fn shift_f10_is_ignored_while_the_search_or_a_toolbar_control_has_focus() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Slash, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let search_focus = ctx.memory(|memory| memory.focused()).expect("search focus");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");

    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::NONE)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let filter_focus = ctx.memory(|memory| memory.focused()).expect("filter focus");
    assert_ne!(filter_focus, search_focus);
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");

    window.app.test_focus_node("session:s1");
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let node_focus = ctx.memory(|memory| memory.focused()).expect("node focus");
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::Tab, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    let toolbar_focus = ctx
        .memory(|memory| memory.focused())
        .expect("toolbar focus");
    assert_ne!(toolbar_focus, node_focus);
    next_frame(
        &mut window,
        &ctx,
        &mut time,
        vec![key_press(egui::Key::F10, egui::Modifiers::SHIFT)],
    )
    .drop_without_applying_deltas();
    let texts = menu_texts(&mut window, &ctx, &mut time);
    assert_lacks(&texts, "Open details");
    assert_lacks(&texts, "Auto-arrange");
}

#[test]
fn right_click_on_the_note_of_an_empty_canvas_opens_the_canvas_menu() {
    for (closes_the_chat, note, first_row) in [
        (
            true,
            crate::state::cards::CLOSED_CARDS_TEXT.1,
            "Show the closed card",
        ),
        (false, "Waiting for a chat", "Auto-arrange"),
    ] {
        let chat = session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0);
        let (mut window, _commands) = cards_app(if closes_the_chat {
            vec![chat]
        } else {
            Vec::new()
        });
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        if closes_the_chat {
            right_click_card(&mut window, &ctx, &mut time, "Fix the bug");
            click_text(&mut window, &ctx, &mut time, "Close card");
        }
        let texts = menu_texts(&mut window, &ctx, &mut time);
        assert_has(&texts, note);
        let has_presets = texts.iter().any(|text| text == "Low (up to 2 workers)");
        assert_eq!(has_presets, !closes_the_chat);

        right_click_text(&mut window, &ctx, &mut time, note);
        let texts = menu_texts(&mut window, &ctx, &mut time);
        for wanted in [first_row, "Fit to view", "Clear finished helpers"] {
            assert_has(&texts, wanted);
        }
    }
}

#[test]
fn choosing_a_chat_in_the_sidebar_shows_its_card_without_saving_a_setting() {
    for is_closed in [false, true] {
        let (mut window, mut commands) = cards_app(vec![
            session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
            session_message("s2", "codex", "Codex", Some("Other task"), 2.0),
        ]);
        let ctx = context(egui::Theme::Light);
        let mut time = 0.0;
        for _ in 0..3 {
            next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        if is_closed {
            right_click_card(&mut window, &ctx, &mut time, "Other task");
            click_text(&mut window, &ctx, &mut time, "Close card");
            assert!(window.app.test_marks().closed.contains_key("session:s2"));
        }
        // The canvas is dragged until no card is in view.
        let start = egui::pos2(SIDEBAR_WIDTH + 15.0, 600.0);
        let end = start + egui::vec2(2000.0, 0.0);
        let button = |pos, pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        for events in [
            vec![egui::Event::PointerMoved(start)],
            vec![button(start, true)],
            vec![egui::Event::PointerMoved(end)],
            vec![button(end, false)],
        ] {
            next_frame(&mut window, &ctx, &mut time, events).drop_without_applying_deltas();
        }
        for title in ["Fix the bug", "Other task"] {
            assert_eq!(canvas_text_rect(&mut window, &ctx, &mut time, title), None);
        }
        window.app.test_navigate(sidebar::View::Changelog);
        while commands.try_recv().is_ok() {}

        click_text(&mut window, &ctx, &mut time, "Other task");
        for _ in 0..8 {
            next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        }
        assert_eq!(window.app.test_page(), sidebar::View::Canvas);
        assert_eq!(window.app.test_selected(), Some("session:s2"));
        assert!(window.app.test_marks().closed.is_empty());
        find_canvas_text_rect(&mut window, &ctx, &mut time, "Other task");
        while let Ok(command) = commands.try_recv() {
            assert!(!matches!(command, ClientCommand::SaveSettings { .. }));
        }
    }
}

#[test]
fn the_keys_for_the_next_helper_bring_back_its_closed_card() {
    let (mut window, _commands) = cards_app(vec![
        session_message("s1", "claude", "Claude Code", Some("Fix the bug"), 2.0),
        change_with_items("c1", "First helper", 1000.0, vec![], None),
        change_with_items("c2", "Second helper", 2000.0, vec![], None),
    ]);
    let ctx = context(egui::Theme::Light);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    right_click_card(&mut window, &ctx, &mut time, "Second helper");
    click_text(&mut window, &ctx, &mut time, "Close card");
    window.app.test_select("call:c1");
    next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    assert!(window.app.test_node_rect("call:c2").is_none());

    for (key, selected) in [
        (egui::Key::CloseBracket, "call:c2"),
        (egui::Key::OpenBracket, "call:c1"),
    ] {
        let press = key_press(key, egui::Modifiers::NONE);
        next_frame(&mut window, &ctx, &mut time, vec![press]).drop_without_applying_deltas();
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
        assert_eq!(window.app.test_selected(), Some(selected));
        assert!(window.app.test_node_rect("call:c2").is_some());
    }
}

#[test]
fn canvas_menu_blocks_window_chrome_drag_and_resize() {
    let (mut window, _commands) = menu_app();
    let ctx = context(egui::Theme::Light);
    super::window_chrome::set_enabled(&ctx, true);
    let mut time = 0.0;
    for _ in 0..3 {
        next_frame(&mut window, &ctx, &mut time, Vec::new()).drop_without_applying_deltas();
    }
    let title = frame_text_centers(&mut window, &ctx, &mut time)
        .into_iter()
        .find(|(text, pos)| text == "Canvas" && pos.y < super::bars::TOP_HEIGHT)
        .map(|(_, pos)| pos)
        .expect("top bar title");
    let edge = egui::pos2(500.0, 2.0);

    // Without an open menu the same presses reach the custom chrome.
    assert_eq!(
        press_for_chrome_commands(&mut window, &ctx, &mut time, title),
        vec![egui::ViewportCommand::StartDrag]
    );
    time += 1.0;
    assert_eq!(
        press_for_chrome_commands(&mut window, &ctx, &mut time, edge),
        vec![egui::ViewportCommand::BeginResize(
            egui::ResizeDirection::North
        )]
    );
    time += 1.0;

    // An open Canvas context menu blocks both header dragging and edge resizing.
    let mut press_while_menu_open = |pos: egui::Pos2, what: &str| {
        right_click_at(&mut window, &ctx, &mut time, egui::pos2(276.0, 300.0));
        assert!(window.app.canvas.menu_open());
        next_frame(
            &mut window,
            &ctx,
            &mut time,
            vec![egui::Event::PointerMoved(pos)],
        )
        .drop_without_applying_deltas();
        let output = next_frame(
            &mut window,
            &ctx,
            &mut time,
            vec![pointer_button(pos, true)],
        );
        let commands = chrome_viewport_commands(&output);
        assert!(
            window.app.canvas.menu_open(),
            "the menu stays open while the pointer is pressed"
        );
        output.drop_without_applying_deltas();
        assert!(
            commands.is_empty(),
            "the menu must block {what}: {commands:?}"
        );
        next_frame(
            &mut window,
            &ctx,
            &mut time,
            vec![pointer_button(pos, false)],
        )
        .drop_without_applying_deltas();
    };
    press_while_menu_open(title, "drag");
    press_while_menu_open(edge, "resize");
}
