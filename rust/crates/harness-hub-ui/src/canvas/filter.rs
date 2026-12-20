//! Node filtering for the canvas: a port of `matchesNodeFilter` and the filter UI state in
//! `page/app.js`. Pure functions without any egui type.

use crate::state::{Node, NodeRole, NodeStatus, Tree};
use std::collections::HashSet;

/// The role and status pills of the floating filter bar, in page order.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FilterPill {
    #[default]
    All,
    Implementor,
    Reader,
    Planner,
    Auditor,
    Panel,
    Failed,
}

impl FilterPill {
    pub const ALL: [FilterPill; 7] = [
        FilterPill::All,
        FilterPill::Implementor,
        FilterPill::Reader,
        FilterPill::Planner,
        FilterPill::Auditor,
        FilterPill::Panel,
        FilterPill::Failed,
    ];

    /// The `data-role-filter` value from the page.
    pub fn id(self) -> &'static str {
        match self {
            FilterPill::All => "all",
            FilterPill::Implementor => "implementor",
            FilterPill::Reader => "reader",
            FilterPill::Planner => "planner",
            FilterPill::Auditor => "auditor",
            FilterPill::Panel => "panel",
            FilterPill::Failed => "failed",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FilterPill::All => "All",
            FilterPill::Implementor => "Implementor",
            FilterPill::Reader => "Reader",
            FilterPill::Planner => "Planner",
            FilterPill::Auditor => "Auditor",
            FilterPill::Panel => "Panel",
            FilterPill::Failed => "Failed",
        }
    }
}

fn role_name(role: NodeRole) -> &'static str {
    match role {
        NodeRole::Architect => "architect",
        NodeRole::Reader => "reader",
        NodeRole::Planner => "planner",
        NodeRole::Implementor => "implementor",
        NodeRole::Auditor => "auditor",
    }
}

fn pill_matches(node: &Node, pill: FilterPill) -> bool {
    match pill {
        FilterPill::All => true,
        FilterPill::Panel => node.subtitle == "panel",
        FilterPill::Failed => {
            matches!(node.status, NodeStatus::Failed | NodeStatus::Timeout)
        }
        FilterPill::Implementor => node.role == NodeRole::Implementor,
        FilterPill::Reader => node.role == NodeRole::Reader,
        FilterPill::Planner => node.role == NodeRole::Planner,
        FilterPill::Auditor => node.role == NodeRole::Auditor,
    }
}

fn query_matches(node: &Node, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let fields = [
        node.title.as_str(),
        node.subtitle.as_str(),
        role_name(node.role),
        node.model.as_str(),
        node.effort.as_str(),
        node.folder.as_str(),
        node.doing.as_str(),
        node.status_text.as_str(),
        node.prompt.as_str(),
    ];
    let mut haystack = String::new();
    for field in fields {
        if field.is_empty() {
            continue;
        }
        if !haystack.is_empty() {
            haystack.push('\n');
        }
        haystack.push_str(field);
    }
    haystack.to_lowercase().contains(needle)
}

/// Whether a node passes the search text and the active pill.
pub fn matches_node(node: &Node, query: &str, pill: FilterPill) -> bool {
    if !pill_matches(node, pill) {
        return false;
    }
    let needle = query.trim().to_lowercase();
    query_matches(node, &needle)
}

/// Whether the filter controls hide anything at all.
pub fn is_active(query: &str, pill: FilterPill) -> bool {
    !query.trim().is_empty() || pill != FilterPill::All
}

/// The text of the filter bar's match counter.
pub fn count_text(active: bool, matches: usize, total: usize) -> String {
    if active {
        format!("{matches} / {total} match")
    } else {
        format!("{total} {}", if total == 1 { "node" } else { "nodes" })
    }
}

/// The node ids that pass the filter, in tree order, plus the total count.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FilterResult {
    pub total: usize,
    pub active: bool,
    pub ids: Vec<String>,
    pub matches: HashSet<String>,
}

/// `collectMatchingNodeIds` plus the counters shown in the filter bar and HUD.
pub fn evaluate(trees: &[Tree], query: &str, pill: FilterPill) -> FilterResult {
    let active = is_active(query, pill);
    let mut result = FilterResult {
        active,
        ..FilterResult::default()
    };
    for tree in trees {
        for node in &tree.nodes {
            result.total += 1;
            if !active || matches_node(node, query, pill) {
                result.ids.push(node.id.clone());
                result.matches.insert(node.id.clone());
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{NodeKind, NodeStatus};

    fn node(id: &str, role: NodeRole) -> Node {
        Node {
            id: id.to_string(),
            kind: NodeKind::Call,
            call_id: Some(id.to_string()),
            session_key: "s1".to_string(),
            parent_id: None,
            role,
            title: format!("Title {id}"),
            subtitle: String::new(),
            model: String::new(),
            effort: String::new(),
            access: String::new(),
            folder: String::new(),
            folder_full: String::new(),
            doing: String::new(),
            prompt: String::new(),
            steps: 0.0,
            steps_label: "0 steps".to_string(),
            started_at: 0.0,
            ended_at: None,
            status: NodeStatus::Idle,
            status_text: "idle".to_string(),
            running: false,
            order: 0.0,
        }
    }

    #[test]
    fn pills_match_roles_panels_and_failures() {
        let implementor = node("c1", NodeRole::Implementor);
        assert!(matches_node(&implementor, "", FilterPill::All));
        assert!(matches_node(&implementor, "", FilterPill::Implementor));
        assert!(!matches_node(&implementor, "", FilterPill::Reader));
        assert!(!matches_node(&implementor, "", FilterPill::Failed));

        let mut panel = node("c2", NodeRole::Reader);
        panel.subtitle = "panel".to_string();
        assert!(matches_node(&panel, "", FilterPill::Panel));
        assert!(matches_node(&panel, "", FilterPill::Reader));
        assert!(!matches_node(&implementor, "", FilterPill::Panel));

        let mut failed = node("c3", NodeRole::Auditor);
        failed.status = NodeStatus::Failed;
        assert!(matches_node(&failed, "", FilterPill::Failed));

        let mut timed_out = node("c4", NodeRole::Planner);
        timed_out.status = NodeStatus::Timeout;
        assert!(matches_node(&timed_out, "", FilterPill::Failed));
        assert_eq!(FilterPill::ALL.len(), 7);
        assert_eq!(FilterPill::ALL[0].id(), "all");
        assert_eq!(FilterPill::ALL[5].label(), "Panel");
        assert_eq!(FilterPill::ALL[6].id(), "failed");
    }

    #[test]
    fn text_search_covers_every_field_and_ignores_case_and_whitespace() {
        let mut call = node("c1", NodeRole::Implementor);
        call.title = "Fix the parser".to_string();
        call.subtitle = "panel".to_string();
        call.model = "DeepSeek-V4".to_string();
        call.effort = "High".to_string();
        call.folder = "src/harness-hub".to_string();
        call.doing = "Reading layout.js".to_string();
        call.status_text = "working".to_string();
        call.prompt = "Please repair the node heights".to_string();
        call.status = NodeStatus::Working;

        for query in [
            "  FIX ",
            "parser",
            "PANEL",
            "deepseek",
            "high",
            "harness-hub",
            "reading",
            "working",
            "node heights",
        ] {
            assert!(
                matches_node(&call, query, FilterPill::All),
                "query {query:?} should match"
            );
        }
        assert!(!matches_node(&call, "missing word", FilterPill::All));
        assert!(matches_node(&call, "fix", FilterPill::Implementor));
        assert!(!matches_node(&call, "fix", FilterPill::Reader));
        assert!(!matches_node(&call, "fix", FilterPill::Failed));
    }

    #[test]
    fn filter_result_keeps_tree_order_and_counts() {
        let first = node("call:1", NodeRole::Implementor);
        let second = node("call:2", NodeRole::Reader);
        let tree = Tree {
            key: "s1".to_string(),
            root_id: "session:s1".to_string(),
            nodes: vec![first, second],
        };
        let all = evaluate(std::slice::from_ref(&tree), "", FilterPill::All);
        assert!(!all.active);
        assert_eq!(all.total, 2);
        assert_eq!(all.ids, vec!["call:1", "call:2"]);

        let readers = evaluate(std::slice::from_ref(&tree), "", FilterPill::Reader);
        assert!(readers.active);
        assert_eq!(readers.ids, vec!["call:2"]);
        assert!(readers.matches.contains("call:2"));
        assert!(!readers.matches.contains("call:1"));

        let none = evaluate(&[tree], "no such text", FilterPill::All);
        assert!(none.active);
        assert!(none.ids.is_empty());
        assert_eq!(none.total, 2);
    }

    #[test]
    fn count_text_matches_the_page() {
        assert_eq!(count_text(false, 0, 0), "0 nodes");
        assert_eq!(count_text(false, 1, 1), "1 node");
        assert_eq!(count_text(false, 3, 3), "3 nodes");
        assert_eq!(count_text(true, 0, 3), "0 / 3 match");
        assert_eq!(count_text(true, 2, 3), "2 / 3 match");
        assert!(!is_active(" ", FilterPill::All));
        assert!(is_active("x", FilterPill::All));
        assert!(is_active("", FilterPill::Failed));
    }
}
