use super::*;
use crate::state::{HubState, NodeRole, NodeStatus, OtherProgram, RunsIn, Tree};
use hub_protocol::{ProcessSource, ShowMode, StreamMessage};
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/cards.json");

fn base_node(id: &str, kind: NodeKind) -> Node {
    Node {
        id: id.to_owned(),
        kind,
        call_id: (kind == NodeKind::Call)
            .then(|| id.strip_prefix("call:").unwrap_or(id).to_owned()),
        session_key: "s1".to_owned(),
        parent_id: None,
        role: match kind {
            NodeKind::Session => NodeRole::Architect,
            NodeKind::Call => NodeRole::Implementor,
        },
        title: id.to_owned(),
        subtitle: String::new(),
        model: String::new(),
        effort: String::new(),
        access: String::new(),
        folder: String::new(),
        folder_full: String::new(),
        own_folder: String::new(),
        doing: String::new(),
        prompt: String::new(),
        steps: 0.0,
        steps_label: String::new(),
        review_label: None,
        started_at: 0.0,
        ended_at: None,
        status: NodeStatus::Idle,
        status_text: "idle".to_owned(),
        running: false,
        order: 0.0,
        runs_in: None,
        harness: String::new(),
        app_title: String::new(),
    }
}

fn session(id: &str, turn: f64) -> Node {
    let mut node = base_node(&format!("session:{id}"), NodeKind::Session);
    node.steps = turn;
    node.harness = "claude".to_owned();
    node
}

fn call(id: &str, parent: &str) -> Node {
    let mut node = base_node(&format!("call:{id}"), NodeKind::Call);
    node.parent_id = Some(parent.to_owned());
    node.harness = "deepseek".to_owned();
    node
}

fn other_program(harness: &str, pid: Option<u64>) -> OtherProgram {
    OtherProgram {
        id: "process:p".to_owned(),
        name: "Program".to_owned(),
        harness: harness.to_owned(),
        pid,
        source: ProcessSource::Mcp,
        note: "",
        hint: String::new(),
    }
}

fn tree(key: &str, nodes: Vec<Node>) -> Tree {
    Tree {
        key: key.to_owned(),
        root_id: nodes.first().map(|node| node.id.clone()),
        nodes,
    }
}

fn shown_ids(trees: &[Tree]) -> Vec<&str> {
    trees
        .iter()
        .flat_map(|tree| tree.nodes.iter().map(|node| node.id.as_str()))
        .collect()
}

fn items_of(groups: &[Vec<MenuItem>]) -> Vec<MenuId> {
    groups
        .iter()
        .flat_map(|group| group.iter().map(|item| item.id))
        .collect()
}

#[test]
fn closing_a_helper_hides_it_and_everything_below_it() {
    let marks = CardMarks::default();
    let trees = vec![
        tree(
            "a",
            vec![
                session("a", 1.0),
                call("deep", "call:under"),
                call("under", "call:top"),
                call("top", "session:a"),
                call("other", "session:a"),
            ],
        ),
        tree("b", vec![session("b", 1.0), call("x", "session:b")]),
    ];
    assert_eq!(hide_closed_cards(&trees, &marks.closed), trees);
    let mut marks = marks;
    close_card(&mut marks, &trees[0].nodes[3]);
    assert_eq!(
        shown_ids(&hide_closed_cards(&trees, &marks.closed)),
        vec!["session:a", "call:other", "session:b", "call:x"]
    );
    close_card(&mut marks, &trees[1].nodes[0]);
    assert_eq!(
        shown_ids(&hide_closed_cards(&trees, &marks.closed)),
        vec!["session:a", "call:other"]
    );
}

#[test]
fn parent_loops_do_not_hang_in_hide_closed_cards() {
    let loop_tree = tree(
        "a",
        vec![session("a", 1.0), call("x", "call:y"), call("y", "call:x")],
    );
    let mut closed = BTreeMap::new();
    closed.insert("call:gone".to_owned(), 0.0);
    assert_eq!(
        shown_ids(&hide_closed_cards(&[loop_tree], &closed)).len(),
        3
    );
}

#[test]
fn closing_unpins_and_a_new_prompt_brings_the_chat_back() {
    let mut marks = CardMarks::default();
    marks.pinned.extend([
        "session:a".to_owned(),
        "call:gone".to_owned(),
        "process:p".to_owned(),
    ]);
    marks.colors.insert("call:gone".to_owned(), CardColor::Blue);
    marks.colors.insert("process:p".to_owned(), CardColor::Pink);
    let session_a = session("a", 1.0);
    close_card(&mut marks, &session_a);
    assert!(!marks.pinned.contains("session:a"));
    assert_eq!(marks.closed.get("session:a"), Some(&1.0));

    let still_closed = refresh_card_marks(&mut marks, &[&session_a]);
    assert!(still_closed);
    assert_eq!(
        marks.closed.keys().map(String::as_str).collect::<Vec<_>>(),
        vec!["session:a"]
    );
    assert!(
        marks.pinned.is_empty(),
        "marks of cards that are gone go, including old program ids"
    );
    assert!(marks.colors.is_empty());
    let session_later = session("a", 2.0);
    let reopened = refresh_card_marks(&mut marks, &[&session_later]);
    assert!(reopened);
    assert!(marks.pinned.is_empty());
    assert!(marks.colors.is_empty());
    assert!(marks.closed.is_empty());
    assert!(!refresh_card_marks(&mut marks, &[&session_later]));
}

#[test]
fn the_menu_offers_what_fits_the_card() {
    assert_eq!(
        items_of(&node_menu(&session("a", 1.0), &CardMenuState::default())),
        vec![
            MenuId::Open,
            MenuId::Pin,
            MenuId::Highlight,
            MenuId::Copy,
            MenuId::Update,
            MenuId::Close
        ]
    );
    let mut with_folder = session("a", 1.0);
    with_folder.folder_full = "/repo".to_owned();
    let state = CardMenuState {
        has_children: true,
        is_moved: true,
        ..CardMenuState::default()
    };
    assert_eq!(
        items_of(&node_menu(&with_folder, &state)),
        vec![
            MenuId::Open,
            MenuId::Collapse,
            MenuId::Pin,
            MenuId::Reset,
            MenuId::Highlight,
            MenuId::Copy,
            MenuId::CopyText,
            MenuId::Update,
            MenuId::Close
        ]
    );
    let pinned = CardMenuState {
        is_moved: true,
        is_pinned: true,
        ..CardMenuState::default()
    };
    assert!(!items_of(&node_menu(&with_folder, &pinned)).contains(&MenuId::Reset));

    let mut helper = call("x", "session:a");
    helper.runs_in = Some(RunsIn {
        text: "DeepSeek Harness · 42".to_owned(),
        hint: String::new(),
        shared: String::new(),
        source: Some(ProcessSource::Mcp),
        pid: Some(42),
    });
    let groups = node_menu(&helper, &CardMenuState::default());
    assert_eq!(
        items_of(&groups),
        vec![
            MenuId::Open,
            MenuId::Pin,
            MenuId::Highlight,
            MenuId::Copy,
            MenuId::CopyText,
            MenuId::Update,
            MenuId::Close
        ]
    );
    let copy = groups
        .iter()
        .flat_map(|group| group.iter())
        .find(|item| item.id == MenuId::CopyText)
        .expect("copy process id");
    assert_eq!(copy.value.as_deref(), Some("42"));
    let close = groups
        .last()
        .and_then(|group| group.first())
        .expect("close");
    assert!(
        close
            .hint
            .as_deref()
            .is_some_and(|hint| hint.contains("keep running"))
    );

    let program = other_program("codex", Some(42));
    let groups = program_menu(&program);
    assert_eq!(
        items_of(&groups),
        vec![MenuId::Open, MenuId::CopyText, MenuId::Update]
    );
    let copy = groups
        .iter()
        .flat_map(|group| group.iter())
        .find(|item| item.id == MenuId::CopyText)
        .expect("copy process id");
    assert_eq!(copy.value.as_deref(), Some("42"));
    assert_eq!(
        items_of(&program_menu(&other_program("codex", None))),
        vec![MenuId::Open, MenuId::Update]
    );
}

#[test]
fn update_items_follow_known_harnesses_of_cards_and_programs() {
    let mut call_node = call("x", "session:a");
    call_node.harness = "antigravity".to_owned();
    let update = node_menu(&call_node, &CardMenuState::default())
        .into_iter()
        .flatten()
        .find(|item| item.id == MenuId::Update)
        .expect("update item");
    assert_eq!(update.label, "Update Google Antigravity");
    assert_eq!(update.value.as_deref(), Some("antigravity"));
    for agent in ["gemini", "glm", "constructor", ""] {
        call_node.harness = agent.to_owned();
        assert!(
            !items_of(&node_menu(&call_node, &CardMenuState::default())).contains(&MenuId::Update),
            "{agent}"
        );
    }
    let update = program_menu(&other_program("codex", Some(1)))
        .into_iter()
        .flatten()
        .find(|item| item.id == MenuId::Update)
        .expect("update item");
    assert_eq!(update.label, "Update OpenAI Codex");
    assert_eq!(update.value.as_deref(), Some("codex"));
    assert!(!items_of(&program_menu(&other_program("cursor", Some(2)))).contains(&MenuId::Update));
}

#[test]
fn the_empty_canvas_offers_closed_cards_only_when_there_are_some() {
    assert_eq!(
        items_of(&canvas_menu(&CanvasMenuOptions::default())),
        vec![MenuId::Arrange, MenuId::Fit, MenuId::Clear]
    );
    let with_closed = |closed_count| {
        canvas_menu(&CanvasMenuOptions {
            closed_count,
            ..Default::default()
        })
    };
    assert_eq!(with_closed(1)[0][0].label, "Show the closed card");
    assert_eq!(with_closed(3)[0][0].label, "Show 3 closed cards");
}

#[test]
fn pinned_call_ids_strip_the_node_prefix() {
    let mut marks = CardMarks::default();
    marks.pinned.extend([
        "call:a".to_owned(),
        "session:b".to_owned(),
        "call:c".to_owned(),
        "process:d".to_owned(),
    ]);
    assert_eq!(
        marks.pinned_call_ids(),
        vec!["a".to_owned(), "c".to_owned()]
    );
}

// ---------------------------------------------------------------------------
// Fixtures from the page's JavaScript

fn fixture_marks(value: &Value) -> CardMarks {
    let mut marks = CardMarks::default();
    for id in value["pinned"].as_array().into_iter().flatten() {
        marks
            .pinned
            .insert(id.as_str().expect("pinned id").to_owned());
    }
    for entry in value["colors"].as_array().into_iter().flatten() {
        let id = entry[0].as_str().expect("color id");
        let color = CardColor::parse(entry[1].as_str().expect("color")).expect("card color");
        marks.colors.insert(id.to_owned(), color);
    }
    for entry in value["closed"].as_array().into_iter().flatten() {
        let id = entry[0].as_str().expect("closed id");
        marks
            .closed
            .insert(id.to_owned(), entry[1].as_f64().expect("closed count"));
    }
    marks
}

fn marks_json(marks: &CardMarks) -> Value {
    let colors: Vec<Value> = marks
        .colors
        .iter()
        .map(|(id, color)| json!([id, color]))
        .collect();
    let closed: Vec<Value> = marks
        .closed
        .iter()
        .map(|(id, count)| {
            let count = if count.fract() == 0.0 {
                Value::from(*count as i64)
            } else {
                json!(count)
            };
            json!([id, count])
        })
        .collect();
    json!({
        "pinned": marks.pinned.iter().collect::<Vec<_>>(),
        "colors": colors,
        "closed": closed,
    })
}

fn fixture_menu_node(value: &Value) -> Node {
    let id = value["id"].as_str().expect("node id");
    let kind = match value["kind"].as_str().expect("node kind") {
        "session" => NodeKind::Session,
        "call" => NodeKind::Call,
        other => panic!("unknown node kind {other}"),
    };
    let mut node = base_node(id, kind);
    node.parent_id = value["parentId"].as_str().map(str::to_owned);
    node.folder_full = value["folderFull"].as_str().unwrap_or("").to_owned();
    if !value["runsIn"].is_null() {
        node.runs_in = Some(RunsIn {
            text: String::new(),
            hint: String::new(),
            shared: String::new(),
            source: None,
            pid: value["runsIn"]["pid"].as_u64(),
        });
    }
    match kind {
        NodeKind::Session => {
            node.harness = value["session"]["harness"]
                .as_str()
                .unwrap_or("")
                .to_owned();
            node.steps = value["session"]["turn"].as_f64().unwrap_or(0.0);
        }
        NodeKind::Call => {
            node.harness = value["call"]["info"]["agent"]
                .as_str()
                .unwrap_or("")
                .to_owned();
        }
    }
    node
}

fn fixture_tree(value: &Value) -> Tree {
    let nodes: Vec<Node> = value["nodes"]
        .as_array()
        .map(|nodes| {
            nodes
                .iter()
                .map(|node| {
                    let id = node["id"].as_str().expect("node id");
                    let kind = if id.starts_with("session:") {
                        NodeKind::Session
                    } else {
                        NodeKind::Call
                    };
                    let mut built = base_node(id, kind);
                    built.parent_id = node["parentId"].as_str().map(str::to_owned);
                    built.running = node["running"].as_bool().unwrap_or(false);
                    if let Some(role) = node["role"].as_str().and_then(helper_role) {
                        built.role = role;
                    }
                    if node["status"] == "closed" {
                        built.status = NodeStatus::Closed;
                    }
                    built
                })
                .collect()
        })
        .unwrap_or_default();
    Tree {
        key: value["key"].as_str().unwrap_or("").to_owned(),
        root_id: value["rootId"].as_str().map(str::to_owned),
        nodes,
    }
}

fn tree_json(tree: &Tree) -> Value {
    json!({
        "key": tree.key,
        "rootId": tree.root_id,
        "nodes": tree.nodes.iter().map(|node| json!({
            "id": node.id,
            "parentId": node.parent_id,
        })).collect::<Vec<_>>(),
    })
}

#[test]
fn fixture_colors_and_hide_closed_cards_match_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    assert_eq!(
        serde_json::to_value(CARD_COLORS).expect("colors serialize"),
        fixture["colors"]
    );
    let cases = fixture["hideClosedCards"]
        .as_array()
        .expect("hideClosedCards array");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let trees: Vec<Tree> = case["trees"]
            .as_array()
            .expect("trees")
            .iter()
            .map(fixture_tree)
            .collect();
        let closed: BTreeMap<String, f64> = case["closed"]
            .as_array()
            .expect("closed")
            .iter()
            .map(|entry| {
                (
                    entry[0].as_str().expect("closed id").to_owned(),
                    entry[1].as_f64().expect("closed count"),
                )
            })
            .collect();
        let actual: Vec<Value> = hide_closed_cards(&trees, &closed)
            .iter()
            .map(tree_json)
            .collect();
        assert_eq!(
            Value::Array(actual),
            case["expected"],
            "hideClosedCards case {name}"
        );
    }
}

#[test]
fn fixture_refresh_card_marks_matches_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let cases = fixture["refreshCardMarks"]
        .as_array()
        .expect("refreshCardMarks array");
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let mut marks = fixture_marks(&case["marks"]);
        let nodes: Vec<Node> = case["nodes"]
            .as_array()
            .expect("nodes")
            .iter()
            .map(fixture_menu_node)
            .collect();
        let refs: Vec<&Node> = nodes.iter().collect();
        refresh_card_marks(&mut marks, &refs);
        assert_eq!(marks_json(&marks), case["expected"], "refresh case {name}");
    }
}

#[test]
fn fixture_node_menu_matches_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let cases = fixture["nodeMenu"].as_array().expect("nodeMenu array");
    assert!(!cases.is_empty());
    for case in cases {
        let node = fixture_menu_node(&case["node"]);
        let options = &case["options"];
        let state = CardMenuState {
            color: options["color"].as_str().and_then(CardColor::parse),
            is_pinned: options["isPinned"].as_bool().unwrap_or(false),
            is_moved: options["isMoved"].as_bool().unwrap_or(false),
            is_collapsed: options["isCollapsed"].as_bool().unwrap_or(false),
            has_children: options["hasChildren"].as_bool().unwrap_or(false),
        };
        let actual = serde_json::to_value(node_menu(&node, &state)).expect("menu serializes");
        assert_eq!(
            actual, case["expected"],
            "nodeMenu for {} {:?}",
            node.id, options
        );
    }
}

#[test]
fn fixture_program_menu_matches_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let cases = fixture["programMenu"]
        .as_array()
        .expect("programMenu array");
    assert!(!cases.is_empty());
    for case in cases {
        let program = OtherProgram {
            id: "process:p".to_owned(),
            name: String::new(),
            harness: case["program"]["harness"]
                .as_str()
                .expect("program harness")
                .to_owned(),
            pid: case["program"]["pid"].as_u64(),
            source: ProcessSource::Mcp,
            note: "",
            hint: String::new(),
        };
        let actual = serde_json::to_value(program_menu(&program)).expect("menu serializes");
        assert_eq!(
            actual, case["expected"],
            "programMenu for {}/{:?}",
            program.harness, program.pid
        );
    }
}

#[test]
fn fixture_canvas_menu_matches_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let cases = fixture["canvasMenu"].as_array().expect("canvasMenu array");
    assert_eq!(cases.len(), 5);
    for case in cases {
        let options = fixture_menu_options(&case["options"]);
        let actual = serde_json::to_value(canvas_menu(&options)).expect("menu serializes");
        assert_eq!(actual, case["expected"], "canvasMenu with {options:?}");
    }
}

fn fixture_menu_options(value: &Value) -> CanvasMenuOptions {
    let roles = value["finishedRoles"].as_array().expect("finished roles");
    CanvasMenuOptions {
        closed_count: value["closedCount"].as_u64().expect("closed count") as usize,
        finished_roles: roles
            .iter()
            .map(|role| helper_role(role.as_str().expect("role id")).expect("known role"))
            .collect(),
        has_closed_chats: value["hasClosedChats"].as_bool().expect("closed chats"),
        can_close_all: value["canCloseAll"].as_bool().expect("can close all"),
    }
}

#[test]
fn fixture_closing_and_clearing_many_cards_match_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let trees: Vec<Tree> = fixture["manyTrees"]
        .as_array()
        .expect("manyTrees array")
        .iter()
        .map(fixture_tree)
        .collect();
    let cases = fixture["manyCards"].as_array().expect("manyCards array");
    assert_eq!(cases.len(), 5);
    for case in cases {
        let name = &case["name"];
        let marks = fixture_marks(case);
        let mut closable = closable_cards(&trees, &marks);
        let ids = |nodes: &[Node]| json!(nodes.iter().map(|node| &node.id).collect::<Vec<_>>());
        assert_eq!(ids(&closable), case["closable"], "closableCards: {name}");
        closable.retain(is_closed_chat);
        assert_eq!(ids(&closable), case["closedChats"], "closed chats: {name}");
        assert_eq!(
            canvas_menu_options(&trees, &marks),
            fixture_menu_options(&case["options"]),
            "canvasMenuOptions: {name}"
        );
        for role in HELPER_ROLES {
            assert_eq!(
                json!(helpers_to_clear(&trees, &marks.pinned, role)),
                case["clear"][role.id()],
                "helpersToClear {}: {name}",
                role.id()
            );
        }
    }
}

#[test]
fn fixture_closed_cards_text_matches_javascript() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("cards fixture JSON");
    let (title, body) = CLOSED_CARDS_TEXT;
    assert_eq!(
        json!({ "title": title, "body": body }),
        fixture["closedCardsText"]
    );
}

#[test]
fn pinned_helpers_of_an_earlier_task_stay_and_closed_cards_return() {
    let now = 1_700_000_000_000.0;
    let mut state = HubState::default();
    state.apply(
        StreamMessage::parse_line(
            r#"{"type":"hello","version":"1","settings":{"show":"task"}}"#,
            now,
        )
        .expect("hello"),
        now,
    );
    for line in [
        r#"{"type":"session","session":{"key":"s","harness":"claude","title":"Claude Code","status":"idle","turn":1,"turnAt":5000,"startedAt":1000,"updatedAt":5000,"folder":"/repo"}}"#,
        r#"{"type":"change","change":{"id":"old","info":{"agent":"deepseek","started":1000,"session":"s"},"end":{"status":"done","at":2000}}}"#,
        r#"{"type":"processes","state":"ready","processes":[{"id":"p","pid":7,"name":"codex","harness":"codex","source":"foreign","status":"unknown"}]}"#,
    ] {
        state.apply(
            StreamMessage::parse_line(line, now).expect("stream message"),
            now,
        );
    }
    let mut marks = CardMarks::default();
    let ids = |trees: &[Tree]| -> Vec<String> {
        trees
            .iter()
            .flat_map(|tree| tree.nodes.iter().map(|node| node.id.clone()))
            .collect()
    };
    assert!(
        !ids(&state.canvas_trees_with_marks(hub_protocol::ShowMode::Task, now, &marks,))
            .contains(&"call:old".to_owned())
    );
    marks.pinned.insert("call:old".to_owned());
    for show in [hub_protocol::ShowMode::Task, hub_protocol::ShowMode::Active] {
        assert!(
            ids(&state.canvas_trees_with_marks(show, now, &marks,))
                .contains(&"call:old".to_owned()),
            "{show:?}"
        );
    }
    state.sync_card_marks(&mut marks, now);
    assert_eq!(marks.pinned.len(), 1);
    state.apply(
        StreamMessage::parse_line(r#"{"type":"drop","ids":["old"]}"#, now).expect("drop"),
        now,
    );
    state.sync_card_marks(&mut marks, now);
    assert!(marks.pinned.is_empty());

    state.apply(
        StreamMessage::parse_line(
            r#"{"type":"change","change":{"id":"old","info":{"agent":"deepseek","started":1000,"session":"s"},"end":{"status":"done","at":2000}}}"#,
            now,
        )
        .expect("old call"),
        now,
    );
    let mut marks = CardMarks::default();
    let trees = state.canvas_trees_with_marks(hub_protocol::ShowMode::All, now, &marks);
    for node in trees.iter().flat_map(|tree| &tree.nodes) {
        if node.kind != NodeKind::Call {
            close_card(&mut marks, node);
        }
    }
    state.sync_card_marks(&mut marks, now);
    assert!(
        ids(&state.canvas_trees_with_marks(hub_protocol::ShowMode::All, now, &marks,)).is_empty()
    );
    state.apply(
        StreamMessage::parse_line(
            r#"{"type":"session","session":{"key":"s","harness":"claude","title":"Claude Code","status":"idle","turn":2,"turnAt":6000,"startedAt":1000,"updatedAt":6000,"folder":"/repo"}}"#,
            now,
        )
        .expect("session"),
        now,
    );
    state.sync_card_marks(&mut marks, now);
    assert_eq!(
        ids(&state.canvas_trees_with_marks(hub_protocol::ShowMode::All, now, &marks,)),
        vec!["session:s".to_owned(), "call:old".to_owned()]
    );
}

#[test]
fn canvas_trees_put_the_program_that_runs_a_chat_on_its_card() {
    let now = 1_700_000_000_000.0;
    let mut state = HubState::default();
    state.apply(
        StreamMessage::parse_line(
            r#"{"type":"hello","version":"1","settings":{"show":"all"}}"#,
            now,
        )
        .expect("hello"),
        now,
    );
    for line in [
        r#"{"type":"session","session":{"key":"s","harness":"claude","title":"Claude Code","status":"working","turn":1,"turnAt":5000,"startedAt":1000,"updatedAt":5000,"folder":"/repo"}}"#,
        r#"{"type":"processes","state":"ready","processes":[{"id":"p","pid":7,"name":"codex","harness":"codex","source":"foreign","status":"unknown","chats":["s"]}]}"#,
    ] {
        state.apply(
            StreamMessage::parse_line(line, now).expect("stream message"),
            now,
        );
    }
    let trees = state.canvas_trees(ShowMode::All, now);
    assert!(
        trees
            .iter()
            .flat_map(|tree| tree.nodes.iter())
            .all(|node| !node.id.starts_with("process:")),
        "programs are not canvas cards"
    );
    let chat = trees
        .iter()
        .flat_map(|tree| tree.nodes.iter())
        .find(|node| node.id == "session:s")
        .expect("chat");
    let runs_in = chat.runs_in.as_ref().expect("runs in");
    assert_eq!(runs_in.text, "OpenAI Codex · 7");
    assert_eq!(runs_in.hint, "Foreign AI · PID 7");
    assert_eq!(runs_in.shared, "");
    assert_eq!(runs_in.source, Some(ProcessSource::Foreign));
    assert_eq!(runs_in.pid, Some(7));
}
