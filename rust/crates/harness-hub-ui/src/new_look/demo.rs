//! Made-up chats, helpers and programs for the trial, and a stand-in for the hub that sends them. They are the messages
//! of a real hub, so the trial goes the same way as a live window.

use crate::client::{ClientCommand, ClientEvent, ClientHandle, Request, SkillCall, offline_handle};
use crate::state::{HubState, NodeStatus};
use hub_protocol::{ShowMode, StreamMessage};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;

/// The helper that is selected when the trial opens.
pub const FIRST_SELECTED: &str = "call:form";

/// The version of the made-up hub. The changelog has a newer one, too.
const VERSION: &str = "0.10.0";

const CHANGELOG: &str = include_str!("demo-changelog.md");

/// Answers what the window asks, the way the hub would.
pub struct Hub {
    asked: UnboundedReceiver<ClientCommand>,
    /// How often settings were saved.
    settings_rev: u64,
}

impl Hub {
    pub fn new() -> (Self, ClientHandle) {
        let (client, asked) = offline_handle();
        let hub = Self {
            asked,
            settings_rev: 0,
        };
        (hub, client)
    }

    /// The answers to everything the window asked since the last time. `state` is what it knows.
    pub fn answers(&mut self, state: &HubState, now_ms: f64) -> Vec<ClientEvent> {
        let mut answers = Vec::new();
        while let Ok(command) = self.asked.try_recv() {
            let is_over = |id: &String| state.call(id).is_some_and(|call| call.end.is_some());
            let drop = |ids: Vec<String>| ClientEvent::Message(Box::new(StreamMessage::Drop(ids)));
            answers.push(match command {
                ClientCommand::SaveSettings { id, patch } => {
                    self.settings_rev += 1;
                    ClientEvent::SettingSaved {
                        id,
                        rev: Some(self.settings_rev),
                        settings: Some(patch),
                    }
                }
                ClientCommand::ClearFinished(keep) => {
                    let all = state.calls().iter().map(|call| call.id.clone());
                    drop(all.filter(|id| is_over(id) && !keep.contains(id)).collect())
                }
                ClientCommand::ClearHelpers(only) => {
                    drop(only.into_iter().filter(is_over).collect())
                }
                ClientCommand::Request(request) => {
                    let result = match &request {
                        Request::Models(_) => Ok(models_and_runs(now_ms)["models"].take()),
                        Request::Pipeline => Ok(models_and_runs(now_ms)["pipeline"].take()),
                        Request::Changelog => {
                            Ok(json!({ "version": VERSION, "markdown": CHANGELOG }))
                        }
                        Request::Plugins(_) => {
                            Ok(serde_json::from_str(include_str!("demo-plugins.json"))
                                .expect("the made-up plugins are JSON"))
                        }
                        Request::Skills => Ok(library(now_ms)["skills"].take()),
                        Request::Tools => Ok(library(now_ms)["tools"].take()),
                        Request::Indexes => Ok(indexes(now_ms)["list"].take()),
                        Request::IndexMap(id) => {
                            let answers = indexes(now_ms);
                            let map = answers["map"].clone();
                            if map["id"] == id.as_str() {
                                Ok(map)
                            } else {
                                Err("This index has no map in the trial.".to_owned())
                            }
                        }
                        Request::Rea { .. } => Ok(demo_rea_status(now_ms)),
                        Request::ReaAction { .. } => Ok(json!({
                            "ok": true,
                            "message": "This is a demo, so REA was not changed.",
                        })),
                        Request::ReaIdentify { file_path } => {
                            Ok(demo_rea_identify(now_ms, Some(file_path)))
                        }
                        Request::CheckUpdate => Ok(new_version(now_ms)),
                        _ => {
                            refusal(&request).map_or_else(|| Ok(json!({})), |text| Err(text.into()))
                        }
                    };
                    ClientEvent::Response { request, result }
                }
                ClientCommand::Skill { id, call } => ClientEvent::Skill {
                    id,
                    result: match call {
                        SkillCall::Read(key) => Ok(skill_text(&key)),
                        SkillCall::Save(_) | SkillCall::Remove(_) => {
                            Err("The trial doesn't change your skills.".to_owned())
                        }
                    },
                },
                ClientCommand::ReportBounds(_)
                | ClientCommand::Shutdown { .. }
                | ClientCommand::Reconnect => continue,
            });
        }
        answers
    }
}

/// What the Presets & Pipeline page asks for, the same as in the page's demo (`dev/demo-teams.js`).
fn models_and_runs(now_ms: f64) -> Value {
    let mut answers: Value = serde_json::from_str(include_str!("demo-presets.json"))
        .expect("the made-up answers are JSON");
    let lock = |worker: &str, path: &str| json!({ "worker": worker, "paths": [path], "expiresAt": now_ms + 590_000.0 });
    for run in answers["pipeline"]["runs"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        run["locks"] = json!([
            lock("worker_01", "src/cart"),
            lock("worker_02", "src/payment"),
            lock("worker_03", "src/account"),
        ]);
    }
    answers
}

/// What the Skills and the Tools page ask for. Its times count from the moment it was written.
pub(super) fn library(now_ms: f64) -> Value {
    let mut answers: Value = serde_json::from_str(include_str!("demo-library.json"))
        .expect("the made-up answers are JSON");
    let moved = now_ms - answers["now"].as_f64().unwrap_or_default();
    let shift = |time: &mut Value| *time = json!(time.as_f64().unwrap_or_default() + moved);
    for page in ["skills", "tools"] {
        let uses = &mut answers[page]["uses"];
        shift(&mut uses["since"]);
        for entry in uses[page].as_object_mut().into_iter().flatten() {
            shift(&mut entry.1["last"]);
        }
    }
    answers
}

fn skill_text(key: &str) -> Value {
    let mut answers = library(0.0);
    let files = answers["skills"]["files"].take();
    let file = files
        .as_array()
        .into_iter()
        .flatten()
        .find(|file| file["key"] == key);
    json!({
        "key": key, "text": answers["text"], "revision": "1",
        "description": file.map_or(Value::Null, |file| file["description"].clone()),
    })
}

/// What the Indexes page asks for. Its times count from the moment it was written.
pub(super) fn indexes(now_ms: f64) -> Value {
    let mut answers: Value = serde_json::from_str(include_str!("demo-indexes.json"))
        .expect("the made-up answers are JSON");
    let moved = now_ms - answers["now"].as_f64().unwrap_or_default();
    let shift = |time: &mut Value| {
        if !time.is_null() {
            *time = json!(time.as_f64().unwrap_or_default() + moved);
        }
    };
    shift(&mut answers["list"]["readAt"]);
    for index in answers["list"]["indexes"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        shift(&mut index["refreshedAt"]);
    }
    answers
}

fn new_version(now_ms: f64) -> Value {
    json!({ "currentVersion": VERSION, "latestVersion": "0.11.0", "latestTag": "v0.11.0", "available": true, "checkedAt": now_ms })
}

/// What the trial says about something that only a real hub can do.
fn refusal(request: &Request) -> Option<&'static str> {
    match request {
        Request::Manager => Some("The trial doesn't open the manager"),
        Request::Update | Request::ClientUpdate(_) => Some("The trial doesn't install updates"),
        Request::Restart => Some("The trial has no hub to restart"),
        Request::Models(_)
        | Request::Pipeline
        | Request::Plugins(_)
        | Request::Skills
        | Request::Tools
        | Request::Indexes
        | Request::IndexMap(_)
        | Request::Rea { .. }
        | Request::ReaAction { .. }
        | Request::ReaIdentify { .. }
        | Request::CheckUpdate
        | Request::Changelog => None,
    }
}

fn demo_rea_credit() -> Value {
    json!({
        "name": "Reverse Engineer Anything (REA)",
        "author": "morluto and contributors",
        "copyright": "Copyright (c) 2026 morluto",
        "license": "MIT",
        "repoUrl": "https://github.com/morluto/rea",
        "licenseUrl": "https://github.com/morluto/rea/blob/main/LICENSE",
        "npmPackage": "rea-agents",
        "npmUrl": "https://www.npmjs.com/package/rea-agents",
    })
}

/// The made-up REA status of the trial, the same as in `dev/demo-page.js`.
fn demo_rea_status(now_ms: f64) -> Value {
    json!({
        "credit": demo_rea_credit(),
        "enabled": true,
        "managedBy": "hub",
        "activeVersion": "7.2.0",
        "previousVersion": "7.1.0",
        "pinnedVersion": null,
        "autoUpdate": true,
        "node": {
            "ok": true,
            "version": "24.22.1",
            "required": "24.22.1",
            "message": "Node.js 24.22.1 is compatible with REA.",
        },
        "installedVersions": ["7.1.0", "7.2.0"],
        "registrations": [
            {
                "client": "dsh",
                "profile": "default",
                "file": "C:/Users/demo/.dsh/cordis.patch.yml",
                "created": false,
                "skipped": false,
            },
            {
                "client": "claude_code",
                "profile": "user",
                "file": "C:/Users/demo/.claude.json",
                "created": false,
                "skipped": true,
            },
        ],
        "providers": [
            { "id": "ghidra", "available": true },
            { "id": "radare2", "available": false },
        ],
        "capabilities": {
            "tools": ["identify_file", "decompile_function"],
            "providers": ["ghidra", "radare2"],
            "availableProviders": ["ghidra"],
            "doctorOk": true,
            "sampleOk": true,
            "runtime": "24.22.1",
            "permissions": [],
        },
        "lastCheckAt": now_ms - 3_600_000.0,
        "pendingActivation": null,
        "pendingReview": null,
        "rejectedVersions": [],
        "lastError": null,
        "licensePresent": true,
        "recentIdentify": [
            {
                "at": now_ms - 420_000.0,
                "ok": true,
                "fileName": "example-game.exe",
                "inputHash": "8f2c1d7b5e4a6c9d0f1e2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f",
                "reaVersion": "7.2.0",
                "fileType": "PE32+ executable (GUI) x86-64",
                "cached": true,
                "observationCount": 2,
                "evidenceCount": 2,
                "warningCount": 1,
            },
            {
                "at": now_ms - 900_000.0,
                "ok": false,
                "fileName": "missing.bin",
                "error": "The file does not exist or cannot be read.",
            },
        ],
    })
}

fn demo_rea_identify(now_ms: f64, file_path: Option<&str>) -> Value {
    let path = file_path
        .filter(|path| !path.trim().is_empty())
        .unwrap_or("C:/work/samples/example-game.exe");
    json!({
        "ok": true,
        "cached": path == "C:/work/samples/example-game.exe",
        "inputHash": "8f2c1d7b5e4a6c9d0f1e2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f",
        "filePath": path,
        "reaVersion": "7.2.0",
        "providerVersions": { "rea": "7.2.0", "ghidra": "11.2.1" },
        "fileType": "PE32+ executable (GUI) x86-64",
        "observations": [
            "Windows PE image with a single .text section and a .rsrc resource table.",
            "Imports user32.dll and d3d11.dll, which suggests a native game client.",
        ],
        "evidence": [
            { "source": "bytes 0-63", "note": "DOS MZ header followed by a PE signature at 0x80." },
            { "source": "imports table", "note": "d3d11.dll!D3D11CreateDevice" },
        ],
        "warnings": ["Symbols are stripped, so function names are synthetic."],
        "unresolvedQuestions": ["Which engine built the executable?"],
        "credit": demo_rea_credit(),
        "at": now_ms,
    })
}

fn read(messages: Vec<Value>, now_ms: f64) -> Vec<StreamMessage> {
    let read = |message| {
        StreamMessage::from_value(message, now_ms)
            .expect("the made-up messages below have every field they need")
    };
    messages.iter().map(read).collect()
}

/// What the hub sends when the trial opens.
pub fn first_messages(now_ms: f64) -> Vec<StreamMessage> {
    read(chats_and_programs(now_ms), now_ms)
}

fn chats_and_programs(now_ms: f64) -> Vec<Value> {
    let ago = |seconds: f64| now_ms - seconds * 1000.0;
    let tool = |key: &str, text: &str, state: &str| json!({ "key": key, "kind": "tool", "text": text, "state": state });
    vec![
        json!({ "type": "hello", "v": 2, "version": VERSION, "platform": "win32", "canPin": true, "settings": {} }),
        shop_chat(
            "working",
            "Add a checkout page with saved cards",
            ago(435.0),
        ),
        json!({ "type": "session", "session": {
            "key": "codex:docs", "harness": "codex", "model": "GPT", "effort": "medium",
            "folder": "C:/work/docs", "status": "idle", "turn": 1, "turnAt": ago(400.0),
            "startedAt": ago(400.0), "updatedAt": ago(90.0), "prompt": "Tidy the release notes",
            "review": { "audit": "done", "debloat": "missing" },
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
                json!({ "key": "t1", "kind": "thinking",
                    "text": "The cart keeps the name and the address already. So the form only needs the card and the choice to save it." }),
                tool("2", "write src/checkout/form.js", "done"),
                json!({ "key": "3", "kind": "tool", "text": "npm test checkout", "state": "failed",
                    "detail": "1 of 8 failed: the field for the expiry date has no label" }),
                json!({ "key": "t2", "kind": "text", "text": "One test found a field without a label. I'm adding it." }),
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
        json!({ "type": "harnesses", "open": ["claude", "codex", "deepseek"] }),
        json!({ "type": "agentApps", "text": "Last check: Claude Code and Codex are up to date." }),
        json!({ "type": "synced" }),
    ]
}

fn shop_chat(status: &str, prompt: &str, turn_at: f64) -> Value {
    json!({ "type": "session", "session": {
        "key": "claude:shop", "harness": "claude", "model": "Opus", "effort": "high",
        "folder": "C:/work/web-shop", "status": status, "turn": 1, "turnAt": turn_at,
        "startedAt": turn_at, "updatedAt": turn_at, "prompt": prompt,
    }})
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

/// More helpers for the first chat, to see the window with a big team. The first ones bring every state and the most a
/// card can hold.
pub fn more_helpers(state: &HubState, now_ms: f64) -> Vec<StreamMessage> {
    if state.call("long").is_none() {
        return read(every_state(now_ms), now_ms);
    }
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
    let made = state.calls().len();
    let helper = |number: usize| {
        let id = format!("more-{number}");
        let title = format!("Look after part {number}");
        let role = ROLES[number % ROLES.len()];
        let mut change = shop_helper(&id, role, &title, "Reading the cart", 1, now_ms - 60_000.0);
        let status = STATES[number % STATES.len()];
        if status != "running" {
            change["end"] = json!({ "status": status, "at": now_ms });
        }
        change
    };
    let changes = (made..made + 5).map(helper).map(as_message).collect();
    read(changes, now_ms)
}

/// Everybody in the first chat finishes. If they have, it gets its next prompt, and a helper joins for it.
pub fn next_moment(state: &HubState, now_ms: f64) -> Vec<StreamMessage> {
    let trees = state.visible_trees(ShowMode::All, now_ms);
    let shop = trees.iter().find(|tree| tree.key == "claude:shop");
    let chat = shop.and_then(|tree| tree.nodes.first());
    let messages = if let Some(chat) = chat.filter(|chat| chat.status == NodeStatus::Working) {
        let end = json!({ "status": "done", "at": now_ms, "answer": "Finished." });
        let at_work = state.calls().iter().filter(|call| call.end.is_none());
        let ends = at_work.map(|call| as_message(json!({ "id": call.id, "end": end })));
        ends.chain([shop_chat("idle", &chat.prompt, chat.started_at)])
            .collect()
    } else {
        let id = format!("next-{}", state.calls().len());
        let title = "Look for mistakes in the checkout";
        let helper = shop_helper(&id, "auditor", title, "Reading the changes", 1, now_ms);
        let chat = shop_chat("working", "Check the new page once more", now_ms);
        vec![chat, as_message(helper)]
    };
    read(messages, now_ms)
}

fn every_state(now_ms: f64) -> Vec<Value> {
    let ago = |seconds: f64| now_ms - seconds * 1000.0;
    let mut elsewhere = shop_helper(
        "elsewhere",
        "merger",
        "Move the buttons to the shared parts",
        "Waiting for the other folder",
        6,
        ago(200.0),
    );
    elsewhere["info"]["folder"] = json!("C:/work/shared-ui");
    elsewhere["end"] = json!({ "status": "timeout", "at": ago(20.0) });
    let mut failed = shop_helper(
        "tests",
        "test-writer",
        "Test the saved cards",
        "",
        9,
        ago(180.0),
    );
    failed["end"] =
        json!({ "status": "failed", "at": ago(30.0), "error": "Two tests no longer pass" });
    let mut cancelled = shop_helper(
        "compare",
        "planner",
        "Compare two payment providers",
        "Reading their price lists",
        2,
        ago(170.0),
    );
    cancelled["end"] = json!({ "status": "cancelled", "at": ago(110.0) });
    let mut stopped = shop_helper("refunds", "auditor", "Check the refunds", "", 0, ago(160.0));
    stopped["end"] = json!({ "status": "stopped", "at": ago(150.0) });
    let long = shop_helper(
        "long",
        "debloater",
        "Take out everything the old checkout needed and the new one does not, one file after the other",
        "Reading src/checkout/old/validate-card-number.js",
        40,
        ago(240.0),
    );
    let mut messages: Vec<Value> = [long, failed, elsewhere, cancelled, stopped]
        .map(as_message)
        .into();
    messages.push(json!({ "type": "session", "session": {
        "key": "antigravity:poster", "harness": "antigravity", "model": "Gemini",
        "folder": "C:/work/poster", "status": "closed", "turn": 1, "turnAt": ago(900.0),
        "startedAt": ago(900.0), "updatedAt": ago(600.0), "prompt": "Draw a poster for the summer sale",
    }}));
    messages
}

fn as_message(change: Value) -> Value {
    json!({ "type": "change", "change": change })
}

fn shop_helper(
    id: &str,
    role: &str,
    title: &str,
    doing: &str,
    steps: usize,
    started: f64,
) -> Value {
    let step = |number: usize| json!({ "key": number.to_string(), "kind": "tool", "text": format!("read src/cart/part-{number}.js"), "state": "done" });
    json!({ "id": id,
        "info": { "caller": "claude", "session": "claude:shop", "agent": "deepseek", "role": role,
            "model": "DeepSeek", "effort": "high", "folder": "C:/work/web-shop", "started": started, "title": title },
        "doing": doing,
        "items": (1..=steps).map(step).collect::<Vec<_>>(),
    })
}
