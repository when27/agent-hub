//! What "Copy" in the menu of a card puts on the clipboard.

use super::logic;
use crate::new_look::panel::model::helpers_of;
use crate::state::{Call, HubState, Node};

/// A chat or helper as Markdown, or "" when it is gone: `nodeMarkdown` in `page/inspector.js`.
pub(super) fn node_markdown(state: &HubState, node_id: &str, now_ms: f64) -> String {
    if let Some(call_id) = node_id.strip_prefix("call:") {
        return state
            .call(call_id)
            .map(|call| build_call_markdown(call, now_ms))
            .unwrap_or_default();
    }
    let trees = state.visible_trees(hub_protocol::ShowMode::All, now_ms);
    let chat = trees.iter().find_map(|tree| {
        let chat = tree.nodes.iter().find(|node| node.id == node_id)?;
        Some(build_session_markdown(chat, &helpers_of(tree, chat)))
    });
    chat.unwrap_or_default()
}

fn build_call_markdown(call: &Call, now_ms: f64) -> String {
    let mut lines = Vec::new();
    lines.push(format!("# {}", logic::format_call_title(call)));
    lines.push(String::new());
    lines.push(format!(
        "- Role: {}",
        crate::state::role_label(logic::call_role(call))
    ));
    lines.push(format!("- Status: {}", logic::call_status_label(call)));
    if let Some(model) = call.info.model.as_deref().filter(|value| !value.is_empty()) {
        lines.push(format!("- Model: {model}"));
    }
    if let Some(effort) = call
        .info
        .effort
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        lines.push(format!("- Effort: {effort}"));
    }
    let access = logic::access_label(call.info.read_only);
    if !access.is_empty() {
        lines.push(format!("- Access: {access}"));
    }
    if !call.info.caller.is_empty() {
        lines.push(format!(
            "- Asked by: {}",
            hub_protocol::harness_label(&call.info.caller)
        ));
    }
    if !call.info.folder.is_empty() {
        lines.push(format!("- Folder: {}", call.info.folder));
    }
    lines.push(format!(
        "- Elapsed: {}",
        crate::state::format_elapsed(
            call.info.started,
            call.end.as_ref().map(|end| end.at),
            now_ms
        )
    ));
    if !call.info.prompt.is_empty() {
        lines.push(String::new());
        lines.push("## Prompt".to_owned());
        lines.push(String::new());
        lines.push(call.info.prompt.clone());
    }
    if let Some(end) = &call.end {
        if !end.answer.is_empty() {
            lines.push(String::new());
            lines.push("## Answer".to_owned());
            lines.push(String::new());
            lines.push(end.answer.clone());
        }
        if !end.error.is_empty() {
            lines.push(String::new());
            lines.push("## Error".to_owned());
            lines.push(String::new());
            lines.push(end.error.clone());
        }
    }
    lines.join("\n")
}

fn build_session_markdown(node: &Node, helpers: &[&Node]) -> String {
    let harness = if node.app_title.is_empty() {
        "Unknown harness"
    } else {
        node.app_title.as_str()
    };
    let model = if node.model.is_empty() {
        "—"
    } else {
        node.model.as_str()
    };
    let effort = if node.effort.is_empty() {
        "—"
    } else {
        node.effort.as_str()
    };
    let folder = if !node.folder_full.is_empty() {
        node.folder_full.as_str()
    } else if !node.folder.is_empty() {
        node.folder.as_str()
    } else {
        "—"
    };
    let status = if node.status_text.is_empty() {
        "idle"
    } else {
        node.status_text.as_str()
    };
    let tasks = node.steps.max(0.0).trunc() as i64;
    let mut lines = vec![
        format!("# {}", node.title),
        String::new(),
        format!("- Harness: {harness}"),
        format!("- Model: {model}"),
        format!("- Effort: {effort}"),
        format!("- Folder: {folder}"),
        format!("- Status: {status}"),
        format!("- Tasks: {tasks}"),
    ];
    if !node.prompt.is_empty() {
        lines.push(String::new());
        lines.push("## Last prompt".to_owned());
        lines.push(String::new());
        lines.push(node.prompt.clone());
    }
    if !helpers.is_empty() {
        lines.push(String::new());
        lines.push("## Helpers".to_owned());
        lines.push(String::new());
        for helper in helpers {
            lines.push(format!(
                "- {} ({}, {})",
                helper.title,
                helper.role.label(),
                helper.status_text
            ));
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests;
