use super::*;
use crate::state::{Call, CallInfo, SyncedState};
use hub_protocol::{
    CallChange, EndRecord, EndStatus, Hello, InfoPatch, ItemKind, ItemOp, ItemState, Role,
    SessionRecord, SessionStatus, ShowMode, StreamMessage,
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
        update_progress: None,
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
    let helpers = helpers_of(tree, node);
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
