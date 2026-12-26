//! Made-up chats, helpers and programs for the trial. They go through the real [`HubState`] as the messages the hub
//! sends, so the new look reads the same data it will get from a live hub.

use crate::state::HubState;
use hub_protocol::StreamMessage;
use serde_json::{Value, json};

/// The helper that is selected when the trial opens.
pub const FIRST_SELECTED: &str = "call:form";

pub fn made_up_state(now_ms: f64) -> HubState {
    let mut state = HubState::default();
    for message in messages(now_ms) {
        let message = StreamMessage::from_value(&message, now_ms)
            .expect("the made-up messages below have every field they need");
        state.apply(message, now_ms);
    }
    state
}

fn messages(now_ms: f64) -> Vec<Value> {
    let ago = |seconds: f64| now_ms - seconds * 1000.0;
    let tool = |key: &str, text: &str, state: &str| json!({ "key": key, "kind": "tool", "text": text, "state": state });
    vec![
        json!({ "type": "session", "session": {
            "key": "claude:shop", "harness": "claude", "model": "Opus", "effort": "high",
            "folder": "C:/work/web-shop", "status": "working", "turn": 1, "turnAt": ago(435.0),
            "startedAt": ago(435.0), "updatedAt": ago(5.0), "prompt": "Add a checkout page with saved cards",
        }}),
        json!({ "type": "session", "session": {
            "key": "codex:docs", "harness": "codex", "model": "GPT", "effort": "medium",
            "folder": "C:/work/docs", "status": "idle", "turn": 1, "turnAt": ago(400.0),
            "startedAt": ago(400.0), "updatedAt": ago(90.0), "prompt": "Tidy the release notes",
        }}),
        json!({ "type": "change", "change": { "id": "reader",
            "info": { "caller": "claude", "session": "claude:shop", "agent": "antigravity", "role": "reader",
                "readOnly": true, "model": "Gemini", "effort": "medium", "folder": "C:/work/web-shop",
                "started": ago(420.0), "title": "Find the payment code",
                "prompt": "Where does the shop handle payments? Name the files and say what is missing for saved cards." },
            "doing": "Found it in 3 files",
            "items": [
                tool("1", "search payment provider", "done"),
                tool("2", "read src/orders/order.js", "done"),
                tool("3", "read src/api/routes.js", "done"),
            ],
            "end": { "status": "done", "at": ago(360.0),
                "answer": "Payments start in src/orders/order.js, in submitOrder. Nothing stores cards yet." },
        }}),
        json!({ "type": "change", "change": { "id": "form",
            "info": { "caller": "claude", "session": "claude:shop", "agent": "deepseek", "role": "implementor",
                "model": "DeepSeek", "effort": "high", "folder": "C:/work/web-shop",
                "started": ago(255.0), "title": "Build the checkout form",
                "prompt": "Build the checkout form in src/checkout/. Use the fields from src/cart/cart.js and leave the payment code alone." },
            "doing": "Styling the card fields",
            "items": [
                tool("1", "read src/cart/cart.js", "done"),
                tool("2", "write src/checkout/form.js", "done"),
                tool("3", "npm test checkout", "failed"),
                tool("4", "edit src/checkout/form.js", "done"),
                tool("5", "edit src/checkout/form.css", "running"),
            ],
        }}),
        docs_helper(
            "plan",
            "planner",
            "Sort the notes by topic",
            "done",
            "Five topics, newest first",
            ago(390.0),
        ),
        docs_helper(
            "check",
            "test-writer",
            "Check the code examples",
            "failed",
            "Two examples no longer run",
            ago(290.0),
        ),
        json!({ "type": "processes", "state": "ready", "processes": [
            { "id": "mcp:5204", "pid": 5204, "harness": "claude", "name": "Claude Code", "source": "mcp",
                "status": "working", "description": "", "chats": ["claude:shop"], "calls": [] },
            { "id": "mcp:7001", "pid": 7001, "harness": "deepseek", "name": "DeepSeek Harness", "source": "mcp",
                "status": "working", "description": "", "chats": [], "calls": ["form"] },
            { "id": "foreign:8100", "pid": 8100, "harness": "cursor", "name": "Cursor", "source": "foreign",
                "status": "unknown", "description": "", "chats": [], "calls": [] },
        ]}),
    ]
}

fn docs_helper(
    id: &str,
    role: &str,
    title: &str,
    status: &str,
    doing: &str,
    started: f64,
) -> Value {
    json!({ "type": "change", "change": { "id": id,
        "info": { "caller": "codex", "session": "codex:docs", "agent": "deepseek", "role": role,
            "model": "DeepSeek", "effort": "high", "folder": "C:/work/docs", "started": started, "title": title },
        "doing": doing,
        "items": [{ "key": "1", "kind": "tool", "text": "read CHANGELOG.md", "state": "done" }],
        "end": { "status": status, "at": started + 90_000.0 },
    }})
}

/// Five more helpers with every state, to see the window with a big team.
pub fn add_helpers(state: &mut HubState, now_ms: f64) {
    const ROLES: [&str; 7] = [
        "reader",
        "implementor",
        "planner",
        "auditor",
        "test-writer",
        "merger",
        "debloater",
    ];
    const STATES: [&str; 4] = ["running", "done", "failed", "timeout"];
    let trees = state.canvas_trees(hub_protocol::ShowMode::All, now_ms);
    let made = trees.iter().map(|tree| tree.nodes.len()).sum::<usize>();
    for number in made..made + 5 {
        let status = STATES[number % STATES.len()];
        let mut change = json!({ "id": format!("more-{number}"),
            "info": { "caller": "claude", "session": "claude:shop", "agent": "deepseek", "role": ROLES[number % ROLES.len()],
                "model": "DeepSeek", "effort": "high", "folder": "C:/work/web-shop",
                "started": now_ms - 60_000.0, "title": format!("Look after part {number}") },
            "doing": "Reading the cart",
            "items": [{ "key": "1", "kind": "tool", "text": "read src/cart/cart.js", "state": "done" }],
        });
        if status != "running" {
            change["end"] = json!({ "status": status, "at": now_ms });
        }
        let message = json!({ "type": "change", "change": change });
        let message = StreamMessage::from_value(&message, now_ms);
        state.apply(
            message.expect("the message has every field it needs"),
            now_ms,
        );
    }
}
