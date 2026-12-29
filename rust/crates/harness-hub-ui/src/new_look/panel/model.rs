//! What the details panel says about a chat, a helper or an AI program: the rules of `page/new-look/panel-model.js`,
//! compared with them through `rust/fixtures/panel.json`.

use super::super::badge::{joined, model_line, start_case, state_word};
use super::super::provider_icons::{Provider, node_provider as node_provider_of};
use crate::shell::logic::has_hidden_last_text;
use crate::state::{
    Call, HubState, Node, NodeKind, NodeRole, NodeStatus, Tree, format_elapsed,
    process_description, process_display_name, process_link_ids, process_node_id,
    process_source_label, process_status_label,
};
use hub_protocol::{ItemKind, ItemState, ProcessRecord, ProcessStatus, harness_label};
use serde::Serialize;

/// The kinds of steps to choose from.
pub const STEP_KINDS: [(&str, Option<ItemKind>); 4] = [
    ("All", None),
    ("Tools", Some(ItemKind::Tool)),
    ("Thinking", Some(ItemKind::Thinking)),
    ("Errors", Some(ItemKind::Error)),
];
/// Fewer steps are seen at a glance, so they get no search.
pub const SEARCH_FROM: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Chat,
    Helper,
    Program,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Fact {
    pub label: &'static str,
    pub value: String,
    pub hint: String,
    /// The card or program that a click opens.
    pub opens: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Text {
    pub title: &'static str,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Link {
    pub id: String,
    pub role: NodeRole,
    pub status: NodeStatus,
    pub title: String,
    pub detail: String,
    pub word: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Links {
    pub title: &'static str,
    /// What stands there without rows.
    pub empty: &'static str,
    pub rows: Vec<Link>,
}

/// The cards that the keys and buttons for the one above, before and after lead to.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Neighbours {
    pub above: Option<String>,
    pub previous: Option<String>,
    pub next: Option<String>,
}

/// Everything the panel says but the steps.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub kind: Kind,
    /// A program has none, because it has no card.
    pub role: Option<NodeRole>,
    pub role_label: &'static str,
    pub line: String,
    pub status: NodeStatus,
    pub word: String,
    pub title: String,
    pub facts: Vec<Fact>,
    pub text: Option<Text>,
    pub links: Option<Links>,
    pub answer: String,
    pub error: String,
    pub neighbours: Neighbours,
}

fn fact(label: &'static str, value: impl Into<String>) -> Fact {
    Fact {
        label,
        value: value.into(),
        hint: String::new(),
        opens: None,
    }
}

fn time_fact(node: &Node, now_ms: f64) -> Fact {
    let label = if node.running { "Running for" } else { "Took" };
    fact(
        label,
        format_elapsed(node.started_at, node.ended_at, now_ms),
    )
}

fn folder_fact(node: &Node) -> Fact {
    Fact {
        hint: node.folder_full.clone(),
        ..fact("Folder", node.folder.clone())
    }
}

/// The programs that run a card.
fn program_facts(state: &HubState, node_id: &str, label: &'static str) -> Vec<Fact> {
    let runs = |process: &&ProcessRecord| process_link_ids(process).any(|id| id == node_id);
    let as_fact = |process: &ProcessRecord| {
        let pid = process.pid.filter(|&pid| pid > 0);
        let pid = pid.map_or(String::new(), |pid| pid.to_string());
        Fact {
            label,
            value: joined(&[&process_display_name(process), &pid]),
            hint: process_source_label(process.source).to_owned(),
            opens: Some(process_node_id(&process.id)),
        }
    };
    state.processes.iter().filter(runs).map(as_fact).collect()
}

fn link(node: &Node, about: &str) -> Link {
    Link {
        id: node.id.clone(),
        role: node.role,
        status: node.status,
        title: node.title.clone(),
        detail: joined(&[node.role.label(), about]),
        word: state_word(node),
    }
}

/// The helpers of a chat: those at work first, then the newest.
pub fn helpers_of<'a>(tree: &'a Tree, chat: &Node) -> Vec<&'a Node> {
    let mut helpers: Vec<&Node> = tree
        .nodes
        .iter()
        .filter(|node| node.id != chat.id)
        .collect();
    helpers.sort_by(|a, b| {
        let by_age = b.order.total_cmp(&a.order);
        b.running.cmp(&a.running).then(by_age)
    });
    helpers
}

fn helper_links(tree: &Tree, chat: &Node) -> Links {
    Links {
        title: "Helpers",
        empty: "No helper has been asked yet.",
        rows: helpers_of(tree, chat)
            .into_iter()
            .map(|node| link(node, &node.model))
            .collect(),
    }
}

/// The calls before and after a call that the same agent or panel made.
pub fn calls_beside(state: &HubState, call_id: &str) -> (Option<String>, Option<String>) {
    let siblings = state.sibling_call_ids(call_id);
    let place = siblings.iter().position(|id| id == call_id);
    let besides = |place: Option<usize>| siblings.get(place?).map(|id| format!("call:{id}"));
    let previous = besides(place.and_then(|place| place.checked_sub(1)));
    (previous, besides(place.map(|place| place + 1)))
}

fn neighbours(state: &HubState, tree: &Tree, node: &Node) -> Neighbours {
    let is_there =
        |id: &&String| **id != node.id && tree.nodes.iter().any(|other| other.id == **id);
    let above = node.parent_id.as_ref().filter(is_there);
    let above = above.or(tree.root_id.as_ref()).cloned();
    let Some(call_id) = node.call_id.as_deref() else {
        return Neighbours::default();
    };
    let (previous, next) = calls_beside(state, call_id);
    Neighbours {
        above,
        previous,
        next,
    }
}

fn card_content(state: &HubState, tree: &Tree, node: &Node, now_ms: f64) -> Content {
    let is_chat = node.kind == NodeKind::Session;
    let call = node.call_id.as_deref().and_then(|id| state.call(id));
    let end = call.and_then(|call| call.end.as_ref());
    let mut facts = Vec::new();
    if is_chat {
        facts.push(fact("App", app_name(node)));
    } else {
        let caller = call.map_or("", |call| call.info.caller.as_str());
        let caller = Some(caller).filter(|caller| !caller.is_empty());
        facts.push(fact(
            "Asked by",
            caller.map_or(String::new(), harness_label),
        ));
    }
    facts.extend([time_fact(node, now_ms), folder_fact(node)]);
    if is_chat {
        facts.push(fact("Tasks", node.steps.to_string()));
        let review = node.review_label.clone().unwrap_or_default();
        facts.push(fact("Review", review));
    }
    let program = match (is_chat, node.status) {
        (true, NodeStatus::Closed) => "Ran in",
        _ => "Program",
    };
    facts.extend(program_facts(state, &node.id, program));
    facts.retain(|fact| !fact.value.is_empty());
    let prompt = if is_chat { "Last prompt" } else { "Prompt" };
    Content {
        kind: if is_chat { Kind::Chat } else { Kind::Helper },
        role: Some(node.role),
        role_label: node.role.label(),
        line: model_line(node),
        status: node.status,
        word: state_word(node),
        title: node.title.clone(),
        facts,
        text: (!node.prompt.is_empty()).then(|| Text {
            title: prompt,
            text: node.prompt.clone(),
        }),
        links: is_chat.then(|| helper_links(tree, node)),
        answer: end.map_or(String::new(), |end| end.answer.clone()),
        error: end.map_or(String::new(), |end| end.error.clone()),
        neighbours: neighbours(state, tree, node),
    }
}

/// The name of a chat's app, also when its program is known.
fn app_name(node: &Node) -> String {
    if node.app_title.is_empty() {
        harness_label(&node.harness)
    } else {
        node.app_title.clone()
    }
}

fn program_content(process: &ProcessRecord, trees: &[Tree]) -> Content {
    let status = match process.status {
        ProcessStatus::Working => NodeStatus::Working,
        ProcessStatus::Idle => NodeStatus::Idle,
        ProcessStatus::Unknown => NodeStatus::Unknown,
    };
    let find = |id: String| {
        let mut nodes = trees.iter().flat_map(|tree| &tree.nodes);
        nodes.find(|node| node.id == id)
    };
    let as_link = |node: &Node| match node.kind {
        NodeKind::Session => link(node, &node.folder),
        NodeKind::Call => link(node, &node.model),
    };
    let rows: Vec<Link> = process_link_ids(process)
        .filter_map(find)
        .map(as_link)
        .collect();
    let pid = process.pid.filter(|&pid| pid > 0);
    let pid = pid.map_or("Not known".to_owned(), |pid| pid.to_string());
    Content {
        kind: Kind::Program,
        role: None,
        role_label: "AI program",
        line: process_source_label(process.source).to_owned(),
        status,
        word: start_case(process_status_label(process.status)),
        title: process_display_name(process),
        facts: vec![fact("Process ID", pid)],
        text: Some(Text {
            title: "What it does",
            text: process_description(process),
        }),
        links: (!rows.is_empty()).then_some(Links {
            title: "Runs these cards",
            empty: "",
            rows,
        }),
        answer: String::new(),
        error: String::new(),
        neighbours: Neighbours::default(),
    }
}

/// The brand icon of the model or agent of a card, when any is known.
pub fn node_provider(trees: &[Tree], node_id: &str) -> Option<Provider> {
    let node = trees
        .iter()
        .flat_map(|tree| &tree.nodes)
        .find(|node| node.id == node_id)?;
    node_provider_of(node)
}

/// What the panel says about `node_id`, or nothing when it is gone. `trees` are all chats with all their cards.
pub fn content(state: &HubState, trees: &[Tree], node_id: &str, now_ms: f64) -> Option<Content> {
    if let Some(process_id) = node_id.strip_prefix("process:") {
        return Some(program_content(state.process(process_id)?, trees));
    }
    trees.iter().find_map(|tree| {
        let node = tree.nodes.iter().find(|node| node.id == node_id)?;
        Some(card_content(state, tree, node, now_ms))
    })
}

/// A step the way the panel shows it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Step<'a> {
    pub key: &'a str,
    pub kind: ItemKind,
    pub status: Option<NodeStatus>,
    pub word: &'static str,
    pub text: &'a str,
    pub detail: &'a str,
}

/// The steps of a helper. The last one is left out when it repeats the answer, and nothing runs in one that is over.
pub fn steps(call: &Call) -> Vec<Step<'_>> {
    let count = call.items.len() - usize::from(has_hidden_last_text(call));
    let is_over = call.end.is_some();
    let items = call.items.iter().take(count);
    items
        .map(|item| {
            let (status, word) = match (item.kind, item.state) {
                (ItemKind::Tool, Some(ItemState::Failed)) => (Some(NodeStatus::Failed), "Failed"),
                (ItemKind::Tool, Some(ItemState::Running)) if !is_over => {
                    (Some(NodeStatus::Working), "Now")
                }
                (ItemKind::Tool, _) => (Some(NodeStatus::Done), "Done"),
                (ItemKind::Error, _) => (Some(NodeStatus::Failed), "Error"),
                _ => (None, ""),
            };
            let is_nameless = item.kind == ItemKind::Tool && item.text.is_empty();
            Step {
                key: &item.key,
                kind: item.kind,
                status,
                word,
                text: if is_nameless { "Tool" } else { &item.text },
                detail: &item.detail,
            }
        })
        .collect()
}

impl Step<'_> {
    /// Whether it has `query` in it and is of the chosen kind. A tool that failed is one of the errors, too.
    pub fn matches(&self, query: &str, kind: Option<ItemKind>) -> bool {
        let has_failed = self.status == Some(NodeStatus::Failed);
        let is_kind =
            kind.is_none_or(|kind| kind == self.kind || (kind == ItemKind::Error && has_failed));
        let query = query.trim().to_lowercase();
        let has_query = || {
            let text = format!("{}\n{}", self.text, self.detail);
            text.to_lowercase().contains(&query)
        };
        is_kind && (query.is_empty() || has_query())
    }
}

pub fn steps_count(shown: usize, all: usize) -> String {
    if shown == all {
        all.to_string()
    } else {
        format!("{shown} of {all}")
    }
}

/// What stands in place of the steps, or "" when there are some to see.
pub fn steps_note(shown: usize, all: usize, is_over: bool) -> &'static str {
    match (shown, all) {
        (1.., _) => "",
        (_, 1..) => "No step matches.",
        _ if is_over => "It reported no steps.",
        _ => "Waiting for its first step…",
    }
}
