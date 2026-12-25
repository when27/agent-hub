use super::{
    InspectorAction, InspectorState, InspectorTarget, Navigation, StepKind, build_call_markdown,
    build_session_markdown, node_markdown, panel, step_matches_filter,
};
use crate::shell::style;
use crate::state::{Call, CallInfo, SyncedState, Tree};
use eframe::egui;
use hub_protocol::{
    CallChange, EndRecord, EndStatus, Hello, InfoPatch, ItemKind, ItemOp, ItemState, ProcessRecord,
    ProcessSource, ProcessStatus, Role, SessionRecord, SessionStatus, ShowMode, StreamMessage,
};

fn hello_message() -> StreamMessage {
    StreamMessage::Hello(Box::new(Hello {
        v: 2.0,
        version: "0.6.0".to_owned(),
        platform: "windows".to_owned(),
        can_pin: true,
        settings: serde_json::json!({}),
        settings_rev: None,
        update: None,
    }))
}

fn session_message(key: &str, title: &str, prompt: Option<&str>, turn: f64) -> StreamMessage {
    StreamMessage::Session(Box::new(SessionRecord {
        key: key.to_owned(),
        harness: "claude".to_owned(),
        title: title.to_owned(),
        model: Some("opus-5.5".to_owned()),
        effort: Some("high".to_owned()),
        folder: "C:\\work\\project".to_owned(),
        status: SessionStatus::Working,
        turn,
        turn_at: Some(900.0),
        prompt: prompt.map(str::to_owned),
        started_at: 500.0,
        updated_at: 900.0,
        implicit: false,
        review: None,
    }))
}

fn info_patch(
    title: &str,
    started: f64,
    session: &str,
    parent: Option<&str>,
    panel: Option<&str>,
) -> InfoPatch {
    InfoPatch {
        caller: Some("claude".to_owned()),
        agent: Some("deepseek".to_owned()),
        title: Some(title.to_owned()),
        folder: Some("C:\\work\\project\\src".to_owned()),
        prompt: Some("Do the task".to_owned()),
        model: Some(Some("deepseek-v4".to_owned())),
        effort: Some(Some("high".to_owned())),
        parent: Some(parent.map(str::to_owned)),
        panel: Some(panel.map(str::to_owned)),
        session: Some(Some(session.to_owned())),
        role: Some(Some(Role::Implementor)),
        read_only: Some(false),
        started: Some(started),
        ..InfoPatch::default()
    }
}

fn item_op(
    key: &str,
    kind: ItemKind,
    text: &str,
    state: Option<ItemState>,
    detail: &str,
) -> ItemOp {
    ItemOp {
        key: key.to_owned(),
        kind: Some(kind),
        text: Some(text.to_owned()),
        append: false,
        state,
        detail: Some(detail.to_owned()),
    }
}

fn call_change(
    id: &str,
    title: &str,
    started: f64,
    session: &str,
    parent: Option<&str>,
    panel: Option<&str>,
    items: Vec<ItemOp>,
    end: Option<EndRecord>,
) -> StreamMessage {
    StreamMessage::Change(Box::new(CallChange {
        id: id.to_owned(),
        reset: false,
        info: Some(info_patch(title, started, session, parent, panel)),
        doing: Some("Reading files".to_owned()),
        items,
        end,
    }))
}

fn base_state(messages: Vec<StreamMessage>) -> SyncedState {
    let mut state = SyncedState::default();
    let _ = state.apply(hello_message(), 1000.0);
    for message in messages {
        let _ = state.apply(message, 1000.0);
    }
    let _ = state.apply(StreamMessage::Synced, 1000.0);
    state
}

fn filter_state() -> SyncedState {
    base_state(vec![
        session_message("s1", "Claude Code", Some("Please fix the bug"), 2.0),
        call_change(
            "c1",
            "Fix bug",
            2000.0,
            "s1",
            None,
            None,
            vec![
                item_op("t1", ItemKind::Text, "Reading the file.", None, ""),
                item_op(
                    "t2",
                    ItemKind::Thinking,
                    "First thought line\nSecond thought line",
                    None,
                    "",
                ),
                item_op(
                    "t3",
                    ItemKind::Tool,
                    "read_file",
                    Some(ItemState::Failed),
                    "src/main.rs",
                ),
                item_op("t4", ItemKind::Error, "Boom happened", None, "stack trace"),
            ],
            None,
        ),
    ])
}

fn navigation_state() -> SyncedState {
    base_state(vec![
        session_message("s1", "Claude Code", Some("Please fix the bug"), 2.0),
        session_message("s2", "Second chat", None, 0.0),
        call_change(
            "c1",
            "Running helper",
            2000.0,
            "s1",
            None,
            None,
            vec![item_op("t1", ItemKind::Text, "Working.", None, "")],
            None,
        ),
        call_change(
            "c2",
            "Old helper",
            3000.0,
            "s1",
            None,
            None,
            vec![item_op("t2", ItemKind::Text, "Finished.", None, "")],
            Some(EndRecord {
                status: EndStatus::Done,
                at: 3500.0,
                answer: String::new(),
                error: String::new(),
            }),
        ),
        call_change(
            "c3",
            "Broken helper",
            4000.0,
            "s1",
            None,
            None,
            vec![],
            Some(EndRecord {
                status: EndStatus::Failed,
                at: 5000.0,
                answer: String::new(),
                error: "Boom".to_owned(),
            }),
        ),
        call_change(
            "c4",
            "Top helper",
            6000.0,
            "s2",
            None,
            None,
            vec![],
            Some(EndRecord {
                status: EndStatus::Done,
                at: 6500.0,
                answer: String::new(),
                error: String::new(),
            }),
        ),
        call_change(
            "c5",
            "Panel one",
            7000.0,
            "s2",
            None,
            Some("p1"),
            vec![],
            None,
        ),
        call_change(
            "c6",
            "Panel two",
            8000.0,
            "s2",
            None,
            Some("p1"),
            vec![],
            None,
        ),
    ])
}

fn long_state() -> SyncedState {
    let long_answer = format!("{}TAIL-MARKER", "word ".repeat(1500));
    base_state(vec![
        session_message("s1", "Claude Code", None, 0.0),
        call_change(
            "long",
            "Long answer",
            3000.0,
            "s1",
            None,
            None,
            vec![
                item_op("t1", ItemKind::Text, "Checking the logs.", None, ""),
                item_op("t2", ItemKind::Text, &long_answer, None, ""),
            ],
            Some(EndRecord {
                status: EndStatus::Done,
                at: 10_000.0,
                answer: long_answer,
                error: String::new(),
            }),
        ),
    ])
}

fn light_palette() -> &'static crate::theme::Palette {
    style::palette_for(egui::Theme::Light)
}

fn render(width: f32, height: f32, build: impl FnMut(&mut egui::Ui)) -> Vec<String> {
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    let palette = light_palette();
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::vec2(width, height),
        )),
        time: Some(0.0),
        ..Default::default()
    };
    let output = ctx.run_ui(input, build);
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    texts
}

fn collect_shape(shape: &egui::Shape, texts: &mut Vec<String>) {
    match shape {
        egui::Shape::Text(text) => texts.push(text.galley.text().to_owned()),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_shape(shape, texts);
            }
        }
        _ => {}
    }
}

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Pos2)>) {
    match shape {
        egui::Shape::Text(text) => {
            out.push((
                text.galley.text().to_owned(),
                text.pos + text.galley.rect.center().to_vec2(),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

fn collect_text_rects(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
    match shape {
        egui::Shape::Text(text) => {
            out.push((
                text.galley.text().to_owned(),
                text.galley.rect.translate(text.pos.to_vec2()),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_rects(shape, out);
            }
        }
        _ => {}
    }
}

fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn assert_has(texts: &[String], needle: &str) {
    assert!(
        texts.iter().any(|text| text.contains(needle)),
        "expected {needle:?} in rendered texts: {texts:?}"
    );
}

fn assert_lacks(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text.contains(needle)),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

fn call_node_ids(navigation: &Navigation) -> Vec<&str> {
    navigation
        .helpers
        .iter()
        .map(|entry| entry.id.as_str())
        .collect()
}

#[test]
fn step_filter_matches_text_and_kind() {
    let item = |kind, text: &str, detail: &str| crate::state::Item {
        key: "k".to_owned(),
        kind,
        text: text.to_owned(),
        state: None,
        detail: detail.to_owned(),
    };
    let text = item(ItemKind::Text, "Reading the File", "details");
    let tool = item(ItemKind::Tool, "run_command", "cargo test");
    let thinking = item(ItemKind::Thinking, "A thought", "");
    let error = item(ItemKind::Error, "Boom", "stack trace");

    assert!(step_matches_filter(&text, "done", "", StepKind::All));
    assert!(!step_matches_filter(&text, "done", "", StepKind::Tool));
    assert!(step_matches_filter(&tool, "done", "", StepKind::Tool));
    assert!(step_matches_filter(
        &thinking,
        "done",
        "",
        StepKind::Thinking
    ));
    assert!(!step_matches_filter(&text, "done", "", StepKind::Thinking));
    assert!(step_matches_filter(&error, "done", "", StepKind::Error));
    assert!(step_matches_filter(&tool, "failed", "", StepKind::Error));
    assert!(!step_matches_filter(&tool, "done", "", StepKind::Error));
    assert!(!step_matches_filter(&text, "done", "", StepKind::Error));

    // The filter text is matched against both the text and the detail, ignoring case.
    assert!(step_matches_filter(
        &text,
        "done",
        "reading the",
        StepKind::All
    ));
    assert!(step_matches_filter(&text, "done", "details", StepKind::All));
    assert!(step_matches_filter(
        &tool,
        "done",
        "cargo test",
        StepKind::All
    ));
    assert!(!step_matches_filter(
        &tool,
        "done",
        "cargo build",
        StepKind::All
    ));
    assert!(step_matches_filter(
        &thinking,
        "done",
        "thought",
        StepKind::Thinking
    ));
}

#[test]
fn inspector_filters_steps_by_text_and_kind() {
    let state = filter_state();
    let call = state.visible().call("c1").cloned().expect("helper");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();

    let render_with = |ui_state: &mut InspectorState| {
        render(1000.0, 1400.0, |ui| {
            let target = InspectorTarget::Helper {
                id: "call:c1",
                call: &call,
            };
            let _ = panel(ui, palette, target, 10_000.0, ui_state);
        })
    };

    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (4)");
    assert_has(&texts, "Filter steps…");
    assert_has(&texts, "All");
    assert_has(&texts, "Tools");
    assert_has(&texts, "Thinking");
    assert_has(&texts, "Errors");
    assert_has(&texts, "Expand thinking");
    assert_has(&texts, "Reading the file.");
    assert_has(&texts, "▸ Thinking");
    assert_has(&texts, "read_file");
    assert_has(&texts, "Boom happened");

    ui_state.step_filter_text = "BOOM".to_owned();
    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (1 OF 4)");
    assert_has(&texts, "Boom happened");
    assert_lacks(&texts, "Reading the file.");
    assert_lacks(&texts, "read_file");

    ui_state.step_filter_text.clear();
    ui_state.step_kind = StepKind::Error;
    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (2 OF 4)");
    assert_has(&texts, "read_file");
    assert_has(&texts, "failed");
    assert_has(&texts, "Boom happened");
    assert_lacks(&texts, "Reading the file.");
    assert_lacks(&texts, "First thought line");

    ui_state.step_kind = StepKind::Thinking;
    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (1 OF 4)");
    assert_has(&texts, "▸ Thinking");
    assert_lacks(&texts, "Boom happened");
    assert_lacks(&texts, "read_file");

    ui_state.step_kind = StepKind::Tool;
    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (1 OF 4)");
    assert_has(&texts, "read_file");
    assert_lacks(&texts, "Boom happened");

    ui_state.step_kind = StepKind::All;
    ui_state.step_filter_text = "nothing matches this".to_owned();
    let texts = render_with(&mut ui_state);
    assert_has(&texts, "STEPS (0 OF 4)");
    assert_has(&texts, "No steps match the filter.");
}

#[test]
fn clicking_kind_pills_and_thinking_toggle_changes_the_view() {
    let state = filter_state();
    let call = state.visible().call("c1").cloned().expect("helper");
    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut ui_state = InspectorState::default();
    let mut frame = 0u32;
    let mut run = |events: Vec<egui::Event>| {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1400.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        frame += 1;
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Helper {
                id: "call:c1",
                call: &call,
            };
            let _ = panel(ui, palette, target, 10_000.0, &mut ui_state);
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        positions
    };
    let find = |positions: &[(String, egui::Pos2)], needle: &str| -> egui::Pos2 {
        positions
            .iter()
            .find(|entry| entry.0 == needle)
            .map(|entry| entry.1)
            .unwrap_or_else(|| panic!("missing rendered text {needle:?}"))
    };
    let click = |run: &mut dyn FnMut(Vec<egui::Event>) -> Vec<(String, egui::Pos2)>,
                 needle: &str| {
        let positions = run(Vec::new());
        let center = find(&positions, needle);
        let _ = run(vec![egui::Event::PointerMoved(center)]);
        let _ = run(vec![pointer_button(center, true)]);

        run(vec![pointer_button(center, false)])
    };

    let positions = run(Vec::new());
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "STEPS (4)");
    let _ = click(&mut run, "Errors");
    let positions = run(Vec::new());
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "STEPS (2 OF 4)");
    assert_has(&texts, "Boom happened");
    assert_lacks(&texts, "Reading the file.");

    let _ = click(&mut run, "All");
    let _ = click(&mut run, "Expand thinking");
    let positions = run(Vec::new());
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "Collapse thinking");
    assert_has(&texts, "▾ Thinking");
    assert_has(&texts, "Second thought line");
}

#[test]
fn tool_names_in_the_inspector_are_selectable_and_copyable() {
    let state = filter_state();
    let call = state.visible().call("c1").cloned().expect("helper");
    let mut ui_state = InspectorState::default();
    let mut run = panel_runner(&call, &mut ui_state);
    let (_, _, positions) = run(Vec::new(), 10_000.0);
    let center = positions
        .iter()
        .find(|entry| entry.0 == "read_file")
        .map(|entry| entry.1)
        .expect("tool name");

    let start = egui::pos2(center.x - 20.0, center.y);
    let end = egui::pos2(center.x + 20.0, center.y);
    let _ = run(vec![egui::Event::PointerMoved(start)], 10_000.0);
    let _ = run(vec![pointer_button(start, true)], 10_000.0);
    let _ = run(vec![egui::Event::PointerMoved(end)], 10_000.0);
    let _ = run(vec![pointer_button(end, false)], 10_000.0);
    let (_, commands, _) = run(vec![egui::Event::Copy], 10_000.0);
    let copied = commands
        .iter()
        .find_map(|command| match command {
            egui::OutputCommand::CopyText(text) => Some(text.clone()),
            _ => None,
        })
        .expect("selecting the tool name should copy its text");
    assert!(!copied.is_empty());
    assert!(
        "read_file".contains(copied.as_str()),
        "selected text should come from the tool name: {copied:?}"
    );
}

#[test]
fn markdown_for_a_helper_matches_the_page_format() {
    let call = Call {
        id: "c9".to_owned(),
        order: 1,
        info: CallInfo {
            caller: "claude".to_owned(),
            agent: "deepseek".to_owned(),
            title: "Fix bug".to_owned(),
            model: Some("deepseek-v4".to_owned()),
            effort: Some("high".to_owned()),
            read_only: Some(false),
            folder: "C:\\work\\project\\src".to_owned(),
            parent: None,
            panel: None,
            role: Some(Role::Implementor),
            session: Some("s1".to_owned()),
            started: 2000.0,
            resumed: false,
            prompt: "Do the task".to_owned(),
        },
        doing: String::new(),
        items: Vec::new(),
        end: Some(EndRecord {
            status: EndStatus::Failed,
            at: 10_000.0,
            answer: "The answer".to_owned(),
            error: "The error".to_owned(),
        }),
    };
    assert_eq!(
        build_call_markdown(&call, 10_000.0),
        "# Fix bug\n\n\
        - Role: Implementor\n\
- Status: failed\n\
- Model: deepseek-v4\n\
- Effort: high\n\
- Access: can edit\n\
- Asked by: Claude Code\n\
- Folder: C:\\work\\project\\src\n\
- Elapsed: 8s\n\n\
## Prompt\n\n\
Do the task\n\n\
## Answer\n\n\
The answer\n\n\
## Error\n\n\
The error"
    );

    let minimal = Call {
        id: "c10".to_owned(),
        order: 2,
        info: CallInfo {
            title: String::new(),
            agent: String::new(),
            read_only: None,
            started: 0.0,
            ..CallInfo::default()
        },
        doing: String::new(),
        items: Vec::new(),
        end: None,
    };
    assert_eq!(
        build_call_markdown(&minimal, 10_000.0),
        "# Reader\n\n- Role: Reader\n- Status: working\n- Elapsed: 0s"
    );
}

#[test]
fn markdown_for_a_chat_matches_the_page_format() {
    let state = navigation_state();
    let trees = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let tree = trees
        .iter()
        .find(|tree| tree.key == "s1")
        .expect("chat tree");
    let node = tree
        .nodes
        .iter()
        .find(|node| node.id == "session:s1")
        .expect("chat node");
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    let helpers = ui_state.navigation.helpers.clone();
    assert_eq!(
        call_node_ids(&ui_state.navigation),
        vec!["call:c1", "call:c3", "call:c2"]
    );
    assert_eq!(
        build_session_markdown(node, &helpers),
        "# Please fix the bug\n\n\
- Harness: Claude Code\n\
- Model: opus-5.5\n\
- Effort: high\n\
- Folder: C:\\work\\project\n\
- Status: working\n\
- Tasks: 2\n\n\
## Last prompt\n\n\
Please fix the bug\n\n\
## Helpers\n\n\
        - Running helper (Implementor, working)\n\
        - Broken helper (Implementor, failed)\n\
        - Old helper (Implementor, done)"
    );

    let mut empty = node.clone();
    empty.prompt.clear();
    assert_eq!(
        build_session_markdown(&empty, &[]),
        "# Please fix the bug\n\n\
- Harness: Claude Code\n\
- Model: opus-5.5\n\
- Effort: high\n\
- Folder: C:\\work\\project\n\
- Status: working\n\
- Tasks: 2"
    );
}

#[test]
fn navigation_links_parent_siblings_children_and_panels() {
    let state = navigation_state();
    let trees: Vec<Tree> = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let mut ui_state = InspectorState::default();

    ui_state.set_navigation(state.visible(), &trees, "call:c2");
    assert_eq!(ui_state.navigation.parent.as_deref(), Some("session:s1"));
    assert_eq!(ui_state.navigation.prev.as_deref(), Some("call:c1"));
    assert_eq!(ui_state.navigation.next.as_deref(), Some("call:c3"));
    assert_eq!(ui_state.sibling(false).as_deref(), Some("call:c1"));
    assert_eq!(ui_state.sibling(true).as_deref(), Some("call:c3"));

    ui_state.set_navigation(state.visible(), &trees, "call:c1");
    assert_eq!(ui_state.navigation.prev, None);
    assert_eq!(ui_state.navigation.next.as_deref(), Some("call:c2"));

    ui_state.set_navigation(state.visible(), &trees, "call:c3");
    assert_eq!(ui_state.navigation.prev.as_deref(), Some("call:c2"));
    assert_eq!(ui_state.navigation.next, None);

    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    assert_eq!(ui_state.navigation.parent, None);
    assert_eq!(ui_state.navigation.prev, None);
    assert_eq!(ui_state.navigation.next, None);
    assert_eq!(
        call_node_ids(&ui_state.navigation),
        vec!["call:c1", "call:c3", "call:c2"]
    );
    assert_eq!(ui_state.sibling(false), None);
    assert_eq!(ui_state.sibling(true), None);

    // Panel members stay inside their panel; other calls keep their actual parent.
    ui_state.set_navigation(state.visible(), &trees, "call:c5");
    assert_eq!(ui_state.navigation.parent.as_deref(), Some("session:s2"));
    assert_eq!(ui_state.navigation.prev, None);
    assert_eq!(ui_state.navigation.next.as_deref(), Some("call:c6"));

    ui_state.set_navigation(state.visible(), &trees, "call:c4");
    assert_eq!(ui_state.navigation.next.as_deref(), Some("call:c5"));

    // A selected node that is gone clears all links for the shortcuts.
    ui_state.set_navigation(state.visible(), &trees, "call:missing");
    assert_eq!(ui_state.sibling(false), None);
    assert_eq!(ui_state.sibling(true), None);

    // Refreshing with the same trees does not rebuild needlessly. A selected call's status does not
    // affect its links, but a changed helper status does affect a chat's helper list.
    ui_state.set_navigation(state.visible(), &trees, "call:c2");
    assert!(
        ui_state
            .navigation
            .matches(state.visible(), &trees, "call:c2")
    );
    let mut status_changed = trees.clone();
    for tree in &mut status_changed {
        for node in &mut tree.nodes {
            if node.id == "call:c2" {
                node.status_text = "changed".to_owned();
            }
        }
    }
    assert!(
        ui_state
            .navigation
            .matches(state.visible(), &status_changed, "call:c2")
    );

    // A sibling leaving the same group in the state invalidates the cached links.
    let mut moved_state = navigation_state();
    let _ = moved_state.apply(
        call_change(
            "c3",
            "Broken helper",
            4000.0,
            "s1",
            Some("c1"),
            None,
            vec![],
            Some(EndRecord {
                status: EndStatus::Failed,
                at: 5000.0,
                answer: String::new(),
                error: "Boom".to_owned(),
            }),
        ),
        10_000.0,
    );
    assert!(
        !ui_state
            .navigation
            .matches(moved_state.visible(), &trees, "call:c2")
    );

    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    assert!(
        ui_state
            .navigation
            .matches(state.visible(), &trees, "session:s1")
    );
    let mut helper_changed = trees.clone();
    for tree in &mut helper_changed {
        for node in &mut tree.nodes {
            if node.id == "call:c3" {
                node.status_text = "changed".to_owned();
            }
        }
    }
    assert!(
        !ui_state
            .navigation
            .matches(state.visible(), &helper_changed, "session:s1")
    );
}

#[test]
fn navigation_panels_follow_sibling_call_ids_across_parents() {
    let state = base_state(vec![
        session_message("s1", "Claude Code", None, 0.0),
        call_change("root1", "Root one", 1000.0, "s1", None, None, vec![], None),
        call_change("root2", "Root two", 2000.0, "s1", None, None, vec![], None),
        call_change(
            "alpha1",
            "Alpha one",
            3000.0,
            "s1",
            Some("root1"),
            Some("alpha"),
            vec![],
            None,
        ),
        call_change(
            "alpha2",
            "Alpha two",
            4000.0,
            "s1",
            Some("root1"),
            Some("alpha"),
            vec![],
            None,
        ),
        call_change(
            "alpha3",
            "Alpha three",
            5000.0,
            "s1",
            Some("root2"),
            Some("alpha"),
            vec![],
            None,
        ),
        call_change(
            "beta1",
            "Beta one",
            6000.0,
            "s1",
            Some("root1"),
            Some("beta"),
            vec![],
            None,
        ),
        call_change(
            "plain",
            "Plain",
            7000.0,
            "s1",
            Some("root1"),
            None,
            vec![],
            None,
        ),
    ]);
    let trees = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let mut ui_state = InspectorState::default();

    // Two panel members share a parent; the third is under another parent but in the same panel.
    ui_state.set_navigation(state.visible(), &trees, "call:alpha2");
    assert_eq!(ui_state.navigation.parent.as_deref(), Some("call:root1"));
    assert_eq!(ui_state.navigation.prev.as_deref(), Some("call:alpha1"));
    assert_eq!(ui_state.navigation.next.as_deref(), Some("call:alpha3"));

    ui_state.set_navigation(state.visible(), &trees, "call:alpha3");
    assert_eq!(ui_state.navigation.parent.as_deref(), Some("call:root2"));
    assert_eq!(ui_state.navigation.prev.as_deref(), Some("call:alpha2"));
    assert_eq!(ui_state.navigation.next, None);

    // A non-panel call stays with its own safe parent and session, excluding the panel across parents.
    ui_state.set_navigation(state.visible(), &trees, "call:plain");
    assert_eq!(ui_state.navigation.parent.as_deref(), Some("call:root1"));
    assert_eq!(ui_state.navigation.prev.as_deref(), Some("call:beta1"));
    assert_eq!(ui_state.navigation.next, None);
}

type PanelOutput = (
    InspectorAction,
    Vec<egui::OutputCommand>,
    Vec<(String, egui::Pos2)>,
);

fn panel_runner<'a>(
    call: &'a Call,
    ui_state: &'a mut InspectorState,
) -> impl FnMut(Vec<egui::Event>, f64) -> PanelOutput + 'a {
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    let palette = light_palette();
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let node_id = format!("call:{}", call.id);
    let mut frame = 0u32;
    move |events: Vec<egui::Event>, now_ms: f64| {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1400.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        frame += 1;
        let mut action = InspectorAction::default();
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Helper { id: &node_id, call };
            action = panel(ui, palette, target, now_ms, ui_state);
        });
        let commands = output.platform_output.commands.clone();
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        (action, commands, positions)
    }
}

fn click_in(
    run: &mut dyn FnMut(Vec<egui::Event>, f64) -> PanelOutput,
    needle: &str,
    now_ms: f64,
) -> PanelOutput {
    let (_, _, positions) = run(Vec::new(), now_ms);
    let center = positions
        .iter()
        .find(|entry| entry.0 == needle)
        .map(|entry| entry.1)
        .unwrap_or_else(|| panic!("missing rendered text {needle:?}"));
    let _ = run(vec![egui::Event::PointerMoved(center)], now_ms);
    let _ = run(vec![pointer_button(center, true)], now_ms);
    run(vec![pointer_button(center, false)], now_ms)
}

#[test]
fn toolbar_actions_locate_reset_navigate_and_copy_markdown() {
    let state = navigation_state();
    let trees = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let call = state.visible().call("c2").cloned().expect("helper");

    // Locate, reset and navigation buttons return the matching action.
    for (needle, check) in [
        ("Locate", 1u8),
        ("Reset pos", 2),
        ("Next →", 3),
        ("← Prev", 4),
        ("↑ Parent", 5),
    ] {
        let mut ui_state = InspectorState::default();
        ui_state.set_navigation(state.visible(), &trees, "call:c2");
        let mut run = panel_runner(&call, &mut ui_state);
        let (action, _, _) = click_in(&mut run, needle, 10_000.0);
        match check {
            1 => assert!(action.locate, "{needle}"),
            2 => assert!(action.reset_position, "{needle}"),
            3 => assert_eq!(action.select.as_deref(), Some("call:c3"), "{needle}"),
            4 => assert_eq!(action.select.as_deref(), Some("call:c1"), "{needle}"),
            5 => assert_eq!(action.select.as_deref(), Some("session:s1"), "{needle}"),
            _ => unreachable!(),
        }
    }

    // Copy MD copies the Markdown summary and briefly changes its label.
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "call:c2");
    let mut run = panel_runner(&call, &mut ui_state);
    let (_, commands, _) = click_in(&mut run, "Copy MD", 10_000.0);
    let copied = commands
        .iter()
        .find_map(|command| match command {
            egui::OutputCommand::CopyText(text) => Some(text.clone()),
            _ => None,
        })
        .expect("clipboard text");
    assert_eq!(copied, build_call_markdown(&call, 10_000.0));
    let (_, _, positions) = run(Vec::new(), 10_000.0);
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "Copied");
    let (_, _, positions) = run(Vec::new(), 11_300.0);
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "Copy MD");
}

#[test]
fn node_markdown_copies_chats_and_helpers_and_nothing_for_missing_or_programs() {
    let state = base_state(vec![
        session_message("s1", "Claude Code", Some("Please fix the bug"), 2.0),
        call_change("c1", "Job", 1100.0, "s1", None, None, vec![], None),
    ]);
    let visible = state.visible();
    let chat = node_markdown(visible, "session:s1", 2000.0);
    assert!(chat.starts_with("# Please fix the bug\n"), "{chat}");
    assert!(chat.contains("## Helpers"), "{chat}");
    let helper = node_markdown(visible, "call:c1", 2000.0);
    assert!(helper.starts_with("# Job\n"), "{helper}");
    assert!(helper.contains("- Role: "), "{helper}");
    for id in ["call:gone", "session:gone", "process:p", ""] {
        assert_eq!(node_markdown(visible, id, 2000.0), "", "{id}");
    }
}

#[test]
fn prompt_and_answer_copy_buttons_copy_their_own_text() {
    let state = base_state(vec![
        session_message("s1", "Claude Code", None, 0.0),
        call_change(
            "c1",
            "Fix bug",
            2000.0,
            "s1",
            None,
            None,
            vec![],
            Some(EndRecord {
                status: EndStatus::Done,
                at: 4000.0,
                answer: "The final answer".to_owned(),
                error: String::new(),
            }),
        ),
    ]);
    let call = state.visible().call("c1").cloned().expect("helper");

    for (needle, expected) in [("Copy", "Do the task"), ("Copy", "The final answer")] {
        let count_before = {
            let mut ui_state = InspectorState::default();
            let mut run = panel_runner(&call, &mut ui_state);
            let (_, _, positions) = run(Vec::new(), 10_000.0);
            positions.iter().filter(|entry| entry.0 == needle).count()
        };
        assert_eq!(count_before, 2, "there are two Copy buttons");
        let mut ui_state = InspectorState::default();
        let mut run = panel_runner(&call, &mut ui_state);
        let (_, _, positions) = run(Vec::new(), 10_000.0);
        let mut matches = positions
            .iter()
            .filter(|entry| entry.0 == needle)
            .map(|entry| entry.1);
        let first = matches.next().expect("first copy button");
        let second = matches.next().expect("second copy button");
        // The prompt button comes before the answer button in the panel.
        let center = if expected == "Do the task" {
            first
        } else {
            second
        };
        let _ = run(vec![egui::Event::PointerMoved(center)], 10_000.0);
        let _ = run(vec![pointer_button(center, true)], 10_000.0);
        let (_, commands, _) = run(vec![pointer_button(center, false)], 10_000.0);
        let copied = commands
            .iter()
            .find_map(|command| match command {
                egui::OutputCommand::CopyText(text) => Some(text.clone()),
                _ => None,
            })
            .expect("clipboard text");
        assert_eq!(copied, expected);
    }
}

#[test]
fn chat_helper_links_select_the_helper() {
    let state = navigation_state();
    let trees = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let tree = trees.iter().find(|tree| tree.key == "s1").expect("tree");
    let node = tree
        .nodes
        .iter()
        .find(|node| node.id == "session:s1")
        .expect("chat node");
    let palette = light_palette();
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = panel(
            ui,
            palette,
            InspectorTarget::Chat {
                id: "session:s1",
                node,
            },
            10_000.0,
            &mut ui_state,
        );
    });
    assert_has(&texts, "HELPERS (3)");
    assert_has(&texts, "Running helper");
    assert_has(&texts, "Broken helper");
    assert_has(&texts, "Old helper");
    assert_has(&texts, "«Implementor» · deepseek-v4");

    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut frame = 0u32;
    let mut run = |events: Vec<egui::Event>| -> (InspectorAction, Vec<(String, egui::Pos2)>) {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1400.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        frame += 1;
        let mut action = InspectorAction::default();
        let output = ctx.run_ui(input, |ui| {
            action = panel(
                ui,
                palette,
                InspectorTarget::Chat {
                    id: "session:s1",
                    node,
                },
                10_000.0,
                &mut ui_state,
            );
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        (action, positions)
    };
    let (_, positions) = run(Vec::new());
    let center = positions
        .iter()
        .find(|entry| entry.0 == "Running helper")
        .map(|entry| entry.1)
        .expect("helper link");
    let _ = run(vec![egui::Event::PointerMoved(center)]);
    let _ = run(vec![pointer_button(center, true)]);
    let (action, _) = run(vec![pointer_button(center, false)]);
    assert_eq!(action.select.as_deref(), Some("call:c1"));
}

#[test]
fn specialist_roles_render_in_inspector_and_markdown() {
    for (role, label) in [
        (Role::TestWriter, "Test Writer"),
        (Role::Merger, "Merger"),
        (Role::Debloater, "Debloater"),
    ] {
        let call = Call {
            id: "c-specialist".to_owned(),
            order: 1,
            info: CallInfo {
                caller: "claude".to_owned(),
                title: "Specialist work".to_owned(),
                role: Some(role),
                read_only: Some(role == Role::Debloater),
                model: Some("deepseek-v4".to_owned()),
                started: 2000.0,
                ..CallInfo::default()
            },
            doing: String::new(),
            items: Vec::new(),
            end: Some(EndRecord {
                status: EndStatus::Done,
                at: 5000.0,
                answer: "Finished".to_owned(),
                error: String::new(),
            }),
        };
        let markdown = build_call_markdown(&call, 6000.0);
        assert!(
            markdown.contains(&format!("- Role: {label}")),
            "markdown for {label}: {markdown}"
        );
        let palette = light_palette();
        let texts = render(1000.0, 800.0, |ui| {
            let mut ui_state = InspectorState::default();
            let _ = panel(
                ui,
                palette,
                InspectorTarget::Helper {
                    id: "call:c-specialist",
                    call: &call,
                },
                6000.0,
                &mut ui_state,
            );
        });
        assert_has(&texts, &format!("«{label}»"));
        assert!(
            texts.iter().any(|text| text == label),
            "role metadata for {label}: {texts:?}"
        );
    }
}

#[test]
fn jump_to_latest_appears_after_scrolling_up_and_returns_to_the_bottom() {
    let state = long_state();
    let call = state.visible().call("long").cloned().expect("helper");
    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(1000.0, 320.0));
    let mut ui_state = InspectorState::default();
    let mut frame = 0u32;
    let mut run = |events: Vec<egui::Event>| {
        let input = egui::RawInput {
            screen_rect: Some(screen),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        frame += 1;
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Helper {
                id: "call:long",
                call: &call,
            };
            let _ = panel(ui, palette, target, 10_000.0, &mut ui_state);
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_rects(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        positions
    };
    let marker_y = |positions: &[(String, egui::Rect)]| -> f32 {
        positions
            .iter()
            .find(|entry| entry.0.contains("TAIL-MARKER"))
            .map_or(f32::INFINITY, |entry| entry.1.bottom())
    };

    for _ in 0..4 {
        let _ = run(Vec::new());
    }
    let positions = run(Vec::new());
    assert!(
        marker_y(&positions) < screen.height(),
        "the bottom should start visible"
    );
    assert!(
        !positions.iter().any(|entry| entry.0 == "Jump to latest"),
        "no jump button at the bottom"
    );

    let wheel = egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, 500.0),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers: egui::Modifiers::NONE,
    };
    let pointer = egui::Event::PointerMoved(egui::pos2(800.0, 200.0));
    let _ = run(vec![pointer, wheel]);
    for _ in 0..40 {
        let _ = run(Vec::new());
    }
    let positions = run(Vec::new());
    assert!(
        marker_y(&positions) > screen.height(),
        "scrolling up should move the bottom off screen"
    );
    let jump = positions
        .iter()
        .find(|entry| entry.0 == "Jump to latest")
        .map(|entry| entry.1.center())
        .expect("jump button after scrolling up");
    assert!(
        jump.y < screen.height(),
        "jump button should be inside the panel"
    );

    let _ = run(vec![egui::Event::PointerMoved(jump)]);
    let _ = run(vec![pointer_button(jump, true)]);
    let _ = run(vec![pointer_button(jump, false)]);
    for _ in 0..3 {
        let _ = run(Vec::new());
    }
    let positions = run(Vec::new());
    assert!(
        marker_y(&positions) < screen.height(),
        "jump to latest should scroll back to the bottom"
    );
    assert!(
        !positions.iter().any(|entry| entry.0 == "Jump to latest"),
        "jump button hides at the bottom"
    );
}

#[test]
fn inspector_shows_full_text_without_preview_buttons() {
    let long_prompt = format!("{}PROMPT-TAIL", "prompt ".repeat(200));
    let long_thinking = format!("{}THINKING-TAIL", "thought ".repeat(200));
    let long_detail = format!("{}DETAIL-TAIL", "detail ".repeat(200));
    let long_answer = format!("{}ANSWER-TAIL", "answer ".repeat(250));
    let state = base_state(vec![
        session_message("s1", "Claude Code", Some(long_prompt.as_str()), 0.0),
        call_change(
            "c1",
            "Long helper",
            2000.0,
            "s1",
            None,
            None,
            vec![
                item_op("t1", ItemKind::Thinking, &long_thinking, None, ""),
                item_op(
                    "t2",
                    ItemKind::Tool,
                    "read_file",
                    Some(ItemState::Running),
                    &long_detail,
                ),
            ],
            Some(EndRecord {
                status: EndStatus::Done,
                at: 4000.0,
                answer: long_answer,
                error: String::new(),
            }),
        ),
    ]);
    let palette = light_palette();
    let mut call = state.visible().call("c1").cloned().expect("helper");
    call.info.prompt = long_prompt;
    let mut ui_state = InspectorState::default();
    ui_state.thinking_open.insert("c1:t1".to_owned(), true);
    // Keep all four blocks in view so egui paints even the last galley.
    let texts = render(1000.0, 6000.0, |ui| {
        let target = InspectorTarget::Helper {
            id: "call:c1",
            call: &call,
        };
        let _ = panel(ui, palette, target, 10_000.0, &mut ui_state);
    });
    assert_has(&texts, "PROMPT-TAIL");
    assert_has(&texts, "THINKING-TAIL");
    assert_has(&texts, "DETAIL-TAIL");
    assert_has(&texts, "ANSWER-TAIL");
    assert_lacks(&texts, "Show all");
    assert_lacks(&texts, "Show less");

    let trees = state.visible().visible_trees(ShowMode::All, 10_000.0);
    let node = trees
        .iter()
        .find(|tree| tree.key == "s1")
        .and_then(|tree| tree.nodes.iter().find(|node| node.id == "session:s1"))
        .expect("chat node");
    let mut chat_state = InspectorState::default();
    let texts = render(1000.0, 1400.0, |ui| {
        let _ = panel(
            ui,
            palette,
            InspectorTarget::Chat {
                id: "session:s1",
                node,
            },
            10_000.0,
            &mut chat_state,
        );
    });
    assert_has(&texts, "PROMPT-TAIL");
    assert_lacks(&texts, "Show all");
    assert_lacks(&texts, "Show less");
}

#[test]
fn process_and_chat_link_to_each_other_in_the_inspector() {
    let process = |chats: &[&str]| StreamMessage::Processes {
        state: hub_protocol::ProcessState::Ready,
        processes: vec![hub_protocol::ProcessRecord {
            id: "pid:4200".to_owned(),
            pid: Some(4200),
            harness: "claude".to_owned(),
            name: "claude.exe".to_owned(),
            source: hub_protocol::ProcessSource::Mcp,
            status: hub_protocol::ProcessStatus::Working,
            description: "Working".to_owned(),
            last_seen_at: None,
            chats: chats.iter().map(|key| (*key).to_owned()).collect(),
            calls: vec!["c1".to_owned()],
        }],
    };
    let mut state = filter_state();
    let _ = state.apply(process(&["s1", "gone"]), 1000.0);
    let trees = state.visible().visible_trees(ShowMode::All, 1000.0);
    let linked = |id: &str| -> Vec<(String, String)> {
        Navigation::from_trees(state.visible(), &trees, id)
            .linked
            .iter()
            .map(|entry| (entry.id.clone(), entry.detail.clone()))
            .collect()
    };
    let program = vec![("process:pid:4200".to_owned(), "PID 4200".to_owned())];
    assert_eq!(linked("session:s1"), program);
    assert_eq!(linked("call:c1"), program);
    let cards: Vec<String> = linked("process:pid:4200")
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(cards, ["session:s1", "call:c1"]);

    let node = &trees[0].nodes[0];
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    let texts = render(1000.0, 1400.0, |ui| {
        let target = InspectorTarget::Chat {
            id: "session:s1",
            node,
        };
        let _ = panel(ui, &crate::theme::LIGHT, target, 10_000.0, &mut ui_state);
    });
    assert_has(&texts, "RUNS IN THIS PROGRAM");
    assert_has(&texts, "«AI Program» · PID 4200");

    let record = state.visible().processes[0].clone();
    ui_state.set_navigation(state.visible(), &trees, "process:pid:4200");
    let texts = render(1000.0, 1400.0, |ui| {
        let target = InspectorTarget::Process {
            id: "process:pid:4200",
            process: &record,
        };
        let _ = panel(ui, &crate::theme::LIGHT, target, 10_000.0, &mut ui_state);
    });
    assert_has(&texts, "RUNS THESE CARDS");
    assert_has(&texts, "Please fix the bug");

    // A process that stops running the chat takes its link away.
    let _ = state.apply(process(&[]), 1000.0);
    ui_state.set_navigation(state.visible(), &trees, "session:s1");
    assert!(ui_state.navigation.linked.is_empty());
}

#[test]
fn helper_inspector_names_the_program_that_runs_it() {
    let process = StreamMessage::Processes {
        state: hub_protocol::ProcessState::Ready,
        processes: vec![hub_protocol::ProcessRecord {
            id: "pid:4200".to_owned(),
            pid: Some(4200),
            harness: "claude".to_owned(),
            name: "claude.exe".to_owned(),
            source: hub_protocol::ProcessSource::Mcp,
            status: hub_protocol::ProcessStatus::Working,
            description: "Working".to_owned(),
            last_seen_at: None,
            chats: vec![],
            calls: vec!["c1".to_owned()],
        }],
    };
    let mut state = filter_state();
    let _ = state.apply(process, 1000.0);
    let trees = state.visible().visible_trees(ShowMode::All, 1000.0);
    let call = state.visible().call("c1").cloned().expect("helper");
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "call:c1");
    let texts = render(1000.0, 1400.0, |ui| {
        let target = InspectorTarget::Helper {
            id: "call:c1",
            call: &call,
        };
        let _ = panel(ui, &crate::theme::LIGHT, target, 10_000.0, &mut ui_state);
    });
    assert_has(&texts, "RUNS IN THIS PROGRAM");
    assert_has(&texts, "Claude Code");
    assert_has(&texts, "«AI Program» · PID 4200");
}

#[test]
fn process_inspector_has_no_call_navigation_and_cannot_copy_markdown() {
    let process = hub_protocol::ProcessRecord {
        id: "mcp:4200".to_owned(),
        pid: Some(4200),
        harness: "claude".to_owned(),
        name: "claude.exe".to_owned(),
        source: hub_protocol::ProcessSource::Mcp,
        status: hub_protocol::ProcessStatus::Working,
        description: "Building the canvas UI".to_owned(),
        last_seen_at: Some(1_700_000_000_000.0),
        chats: vec![],
        calls: vec![],
    };
    let state = base_state(vec![
        session_message("s1", "Claude Code", Some("Please fix the bug"), 2.0),
        StreamMessage::Processes {
            state: hub_protocol::ProcessState::Ready,
            processes: vec![process.clone()],
        },
    ]);
    let trees = state.visible().visible_trees(ShowMode::All, 1000.0);
    let navigation = Navigation::from_trees(state.visible(), &trees, "process:mcp:4200");
    assert!(navigation.parent.is_none());
    assert!(navigation.prev.is_none());
    assert!(navigation.next.is_none());
    assert!(navigation.helpers.is_empty());
    let target = InspectorTarget::Process {
        id: "process:mcp:4200",
        process: &process,
    };
    assert!(super::build_markdown(&target, &navigation, 1000.0).is_empty());
    let mut ui_state = InspectorState::default();
    ui_state.set_navigation(state.visible(), &trees, "process:mcp:4200");
    assert_eq!(ui_state.sibling(true), None);
    assert_eq!(ui_state.sibling(false), None);
    assert!(ui_state.navigation_for("process:mcp:4200").is_some());
    assert!(
        ui_state
            .navigation_for("process:mcp:4200")
            .is_some_and(|nav| {
                nav.parent.is_none()
                    && nav.prev.is_none()
                    && nav.next.is_none()
                    && nav.helpers.is_empty()
            })
    );
}

#[test]
fn program_inspector_disables_locate_reset_and_copy_markdown() {
    let process = ProcessRecord {
        id: "mcp:4200".to_owned(),
        pid: Some(4200),
        harness: "claude".to_owned(),
        name: "claude.exe".to_owned(),
        source: ProcessSource::Mcp,
        status: ProcessStatus::Working,
        description: "Building the canvas UI".to_owned(),
        last_seen_at: None,
        chats: vec![],
        calls: vec![],
    };
    let palette = light_palette();
    let ctx = egui::Context::default();
    style::init(&ctx);
    ctx.set_theme(egui::ThemePreference::Light);
    style::apply_visuals(&ctx, palette, egui::Theme::Light);
    let mut ui_state = InspectorState::default();
    let mut frame = 0u32;
    let mut run = |events: Vec<egui::Event>| -> (InspectorAction, Vec<(String, egui::Pos2)>) {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(1000.0, 1400.0),
            )),
            time: Some(f64::from(frame) * 0.1),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        frame += 1;
        let mut action = InspectorAction::default();
        let output = ctx.run_ui(input, |ui| {
            let target = InspectorTarget::Process {
                id: "process:mcp:4200",
                process: &process,
            };
            action = panel(ui, palette, target, 10_000.0, &mut ui_state);
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        output.drop_without_applying_deltas();
        (action, positions)
    };
    let (_, positions) = run(Vec::new());
    let texts: Vec<String> = positions.iter().map(|entry| entry.0.clone()).collect();
    assert_has(&texts, "«AI Program»");
    assert_has(&texts, "Claude Code");
    for needle in ["Locate", "Reset pos", "Copy MD"] {
        assert_has(&texts, needle);
        let center = positions
            .iter()
            .find(|entry| entry.0 == needle)
            .map(|entry| entry.1)
            .unwrap_or_else(|| panic!("missing {needle:?}"));
        let _ = run(vec![egui::Event::PointerMoved(center)]);
        let _ = run(vec![pointer_button(center, true)]);
        let (action, _) = run(vec![pointer_button(center, false)]);
        assert!(!action.locate, "{needle} must be disabled for a program");
        assert!(
            !action.reset_position,
            "{needle} must be disabled for a program"
        );
        assert_eq!(action.select, None, "{needle} must not navigate");
        assert!(!action.close);
    }
}
