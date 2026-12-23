//! Node filtering for the canvas: a port of `matchesNodeFilter` and the filter UI state in
//! `page/app.js`. Pure functions without any egui type.

use crate::state::{Node, NodeKind, NodeRole, NodeStatus, Tree};
use std::collections::HashSet;

/// The role and status pills of the floating filter bar, in page order.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FilterPill {
    #[default]
    All,
    Processes,
    Implementor,
    Reader,
    Planner,
    Auditor,
    TestWriter,
    Debloater,
    Panel,
    Failed,
}

impl FilterPill {
    pub const ALL: [FilterPill; 10] = [
        FilterPill::All,
        FilterPill::Processes,
        FilterPill::Implementor,
        FilterPill::Reader,
        FilterPill::Planner,
        FilterPill::Auditor,
        FilterPill::TestWriter,
        FilterPill::Debloater,
        FilterPill::Panel,
        FilterPill::Failed,
    ];

    /// The `data-role-filter` value from the page.
    pub fn id(self) -> &'static str {
        match self {
            FilterPill::All => "all",
            FilterPill::Processes => "processes",
            FilterPill::Implementor => "implementor",
            FilterPill::Reader => "reader",
            FilterPill::Planner => "planner",
            FilterPill::Auditor => "auditor",
            FilterPill::TestWriter => "test-writer",
            FilterPill::Debloater => "debloater",
            FilterPill::Panel => "panel",
            FilterPill::Failed => "failed",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FilterPill::All => "All",
            FilterPill::Processes => "Processes",
            FilterPill::Implementor => "Implementor",
            FilterPill::Reader => "Reader",
            FilterPill::Planner => "Planner",
            FilterPill::Auditor => "Auditor",
            FilterPill::TestWriter => "Test Writer",
            FilterPill::Debloater => "Debloater",
            FilterPill::Panel => "Panel",
            FilterPill::Failed => "Failed",
        }
    }
}

fn is_process(node: &Node) -> bool {
    node.kind == NodeKind::Process || node.role == NodeRole::Process
}

fn pill_matches(node: &Node, pill: FilterPill) -> bool {
    match pill {
        FilterPill::All => true,
        FilterPill::Processes => is_process(node),
        FilterPill::Panel => !is_process(node) && node.subtitle == "panel",
        FilterPill::Failed => {
            !is_process(node) && matches!(node.status, NodeStatus::Failed | NodeStatus::Timeout)
        }
        FilterPill::Implementor => node.role == NodeRole::Implementor,
        FilterPill::Reader => node.role == NodeRole::Reader,
        FilterPill::Planner => node.role == NodeRole::Planner,
        FilterPill::Auditor => node.role == NodeRole::Auditor,
        FilterPill::TestWriter => node.role == NodeRole::TestWriter,
        FilterPill::Debloater => node.role == NodeRole::Debloater,
    }
}

fn query_matches(node: &Node, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let pid_label = node.pid.map(|pid| format!("pid {pid}"));
    let pid_digits = node.pid.map(|pid| pid.to_string());
    let source = node.source.map(|source| source.id()).unwrap_or("");
    let status_id = match node.status {
        NodeStatus::Working => "working",
        NodeStatus::Done => "done",
        NodeStatus::Failed => "failed",
        NodeStatus::Timeout => "timeout",
        NodeStatus::Cancelled => "cancelled",
        NodeStatus::Stopped => "stopped",
        NodeStatus::Idle => "idle",
        NodeStatus::Closed => "closed",
        NodeStatus::Unknown => "unknown",
    };
    let fields = [
        node.title.as_str(),
        node.subtitle.as_str(),
        node.role.id(),
        node.role.label(),
        node.model.as_str(),
        node.effort.as_str(),
        node.folder.as_str(),
        node.doing.as_str(),
        node.status_text.as_str(),
        node.prompt.as_str(),
        node.description.as_str(),
        node.provenance.as_str(),
        source,
        node.harness.as_str(),
        node.process_name.as_str(),
        node.link_text.as_str(),
        status_id,
        pid_label.as_deref().unwrap_or(""),
        pid_digits.as_deref().unwrap_or(""),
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
            review_label: None,
            started_at: 0.0,
            ended_at: None,
            status: NodeStatus::Idle,
            status_text: "idle".to_string(),
            running: false,
            order: 0.0,
            process_id: None,
            provenance: String::new(),
            source: None,
            harness: String::new(),
            process_name: String::new(),
            description: String::new(),
            pid: None,
            last_seen_at: None,
            refreshing: false,
            program: String::new(),
            links: vec![],
            link_text: String::new(),
            process: None,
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
        let writer = node("c5", NodeRole::TestWriter);
        assert!(matches_node(&writer, "", FilterPill::TestWriter));
        assert!(!matches_node(&writer, "", FilterPill::Debloater));
        assert!(!matches_node(&writer, "", FilterPill::Auditor));
        let debloater = node("c6", NodeRole::Debloater);
        assert!(matches_node(&debloater, "", FilterPill::Debloater));
        assert!(!matches_node(&debloater, "", FilterPill::TestWriter));
        assert!(matches_node(&writer, "Test Writer", FilterPill::All));
        assert!(matches_node(&writer, "test-writer", FilterPill::All));
        assert!(matches_node(&debloater, "debloater", FilterPill::Debloater));

        assert_eq!(FilterPill::ALL.len(), 10);
        assert_eq!(FilterPill::ALL[0].id(), "all");
        assert_eq!(FilterPill::ALL[1].id(), "processes");
        assert_eq!(FilterPill::ALL[1].label(), "Processes");
        assert_eq!(FilterPill::ALL[6].id(), "test-writer");
        assert_eq!(FilterPill::ALL[6].label(), "Test Writer");
        assert_eq!(FilterPill::ALL[7].id(), "debloater");
        assert_eq!(FilterPill::ALL[7].label(), "Debloater");
        assert_eq!(FilterPill::ALL[8].label(), "Panel");
        assert_eq!(FilterPill::ALL[9].id(), "failed");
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
            root_id: Some("session:s1".to_string()),
            nodes: vec![first, second],
            lane: None,
            state: None,
            refreshing: false,
            filtered: false,
            message: String::new(),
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

    fn process_node(
        id: &str,
        pid: Option<u64>,
        harness: &str,
        name: &str,
        source: hub_protocol::ProcessSource,
        status: hub_protocol::ProcessStatus,
        description: &str,
    ) -> Node {
        let record = hub_protocol::ProcessRecord {
            id: id.to_string(),
            pid,
            harness: harness.to_string(),
            name: name.to_string(),
            source,
            status,
            description: description.to_string(),
            last_seen_at: Some(1_700_000_000_000.0),
            chats: vec![],
            calls: vec![],
        };
        crate::state::build_process_node(&record, false)
    }

    #[test]
    fn processes_pill_and_helper_filters_dim_process_nodes_appropriately() {
        use hub_protocol::{ProcessSource, ProcessStatus};
        let proc = process_node(
            "mcp:4200",
            Some(4200),
            "claude",
            "claude.exe",
            ProcessSource::Mcp,
            ProcessStatus::Working,
            "Building the canvas UI",
        );
        let foreign = process_node(
            "foreign:5100",
            Some(5100),
            "codex",
            "codex",
            ProcessSource::Foreign,
            ProcessStatus::Idle,
            "Running externally · activity unavailable",
        );
        let no_pid = process_node(
            "session:deepseek:s1",
            None,
            "deepseek",
            "DeepSeek Harness",
            ProcessSource::Mcp,
            ProcessStatus::Idle,
            "Idle · connected to Hub",
        );
        let session = node("session:s1", NodeRole::Architect);
        assert!(matches_node(&proc, "", FilterPill::All));
        assert!(matches_node(&proc, "", FilterPill::Processes));
        assert!(!matches_node(&session, "", FilterPill::Processes));
        for query in [
            "Claude Code",
            "claude",
            "4200",
            "PID 4200",
            "pid 4200",
            "mcp",
            "MCP native",
            "working",
            "Building the canvas UI",
            "AI Process",
            "process",
        ] {
            assert!(
                matches_node(&proc, query, FilterPill::All),
                "expected process query {query:?} to match"
            );
        }
        assert!(!matches_node(&proc, "missing activity", FilterPill::All));
        assert!(!matches_node(&proc, "codex", FilterPill::All));
        for query in [
            "OpenAI Codex",
            "Foreign AI",
            "foreign",
            "idle",
            "activity unavailable",
        ] {
            assert!(
                matches_node(&foreign, query, FilterPill::All),
                "expected foreign query {query:?} to match"
            );
        }
        for query in ["Session · no PID", "deepseek", "DeepSeek Harness"] {
            assert!(
                matches_node(&no_pid, query, FilterPill::All),
                "expected no-pid query {query:?} to match"
            );
        }
        assert!(matches_node(&proc, "canvas", FilterPill::Processes));
        assert!(!matches_node(&proc, "login", FilterPill::Processes));
        for role_filter in [
            FilterPill::Implementor,
            FilterPill::Reader,
            FilterPill::Planner,
            FilterPill::Auditor,
            FilterPill::TestWriter,
            FilterPill::Debloater,
            FilterPill::Panel,
            FilterPill::Failed,
        ] {
            assert!(
                !matches_node(&proc, "", role_filter),
                "process must be dimmed by {:?}",
                role_filter
            );
            assert!(!matches_node(&foreign, "", role_filter));
        }
    }

    #[test]
    fn evaluate_counts_process_nodes_and_hud_stats_exclude_them() {
        use hub_protocol::{ProcessSource, ProcessStatus};
        let mut session = node("session:s1", NodeRole::Architect);
        session.kind = NodeKind::Session;
        session.subtitle = "Claude Code".to_string();
        let process = process_node(
            "mcp:4200",
            Some(4200),
            "claude",
            "claude.exe",
            ProcessSource::Mcp,
            ProcessStatus::Working,
            "Building the canvas UI",
        );
        let tree = Tree {
            key: "s1".to_string(),
            root_id: Some("session:s1".to_string()),
            nodes: vec![session, process.clone()],
            lane: None,
            state: None,
            refreshing: false,
            filtered: false,
            message: String::new(),
        };
        let lane = Tree {
            key: crate::state::PROCESS_LANE_KEY.to_string(),
            root_id: None,
            nodes: vec![process],
            lane: Some(crate::state::PROCESS_LANE.to_string()),
            state: Some(hub_protocol::ProcessState::Ready),
            refreshing: false,
            filtered: false,
            message: String::new(),
        };
        let all = evaluate(&[tree.clone(), lane.clone()], "", FilterPill::All);
        // The same process node appears in both trees here; count it as evaluated.
        assert_eq!(all.total, 3);
        let processes = evaluate(&[tree, lane], "", FilterPill::Processes);
        assert_eq!(processes.total, 3);
        assert_eq!(processes.ids.len(), 2);
        assert!(processes.matches.contains("process:mcp:4200"));
        assert!(!processes.matches.contains("session:s1"));

        let stats = crate::canvas::overlays::collect_canvas_stats(&[
            Tree {
                key: "s1".to_string(),
                root_id: Some("session:s1".to_string()),
                nodes: vec![node("session:s1", NodeRole::Architect)],
                lane: None,
                state: None,
                refreshing: false,
                filtered: false,
                message: String::new(),
            },
            Tree {
                key: crate::state::PROCESS_LANE_KEY.to_string(),
                root_id: None,
                nodes: vec![process_node(
                    "mcp:1",
                    Some(1),
                    "claude",
                    "",
                    ProcessSource::Mcp,
                    ProcessStatus::Working,
                    "Busy",
                )],
                lane: Some(crate::state::PROCESS_LANE.to_string()),
                state: Some(hub_protocol::ProcessState::Ready),
                refreshing: false,
                filtered: false,
                message: String::new(),
            },
        ]);
        assert_eq!(
            stats,
            crate::state::CanvasStats {
                total: 1,
                running: 0,
                done: 0,
                failed: 0,
                panels: 0,
            }
        );
    }
}
