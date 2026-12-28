//! What the Plugins page says. The page of the browser has the same rules in `page/new-look/plugins-model.js`, compared
//! through `rust/fixtures/plugins.json`.

use crate::state::NodeStatus;
use serde::Deserialize;
use serde_json::Value;

const HUB_LEAD: &str = "Skills, roles, file formats and presets for all your agents. \"agent-hub plugins\" in a terminal adds one and turns it on or off.";
const NO_APPS: &str = "Connect your agent apps in Manage Agent Hub to see their plugins here.";

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Plugin {
    id: String,
    title: String,
    description: String,
    version: String,
    state: String,
    parts: Vec<String>,
    source: String,
    problem: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct AppPlugins {
    id: String,
    title: String,
    error: String,
    plugins: Vec<Plugin>,
}

/// The answer of `GET /plugins`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Plugins {
    hub: Vec<Plugin>,
    apps: Vec<AppPlugins>,
}

impl Plugins {
    pub fn parse(answer: Value) -> Result<Self, String> {
        serde_json::from_value(answer)
            .map_err(|_| "Harness Hub sent a list that this window can't read.".to_owned())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub title: String,
    pub version: String,
    pub description: String,
    /// What it brings and where it comes from.
    pub details: String,
    /// What is wrong with it.
    pub note: String,
    pub word: &'static str,
    /// Whose symbol and colour the word has. None when the app doesn't say whether the plugin is on.
    pub status: Option<NodeStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    pub id: String,
    pub title: String,
    pub count: String,
    pub lead: &'static str,
    /// Why nobody can use these plugins now, for an app that isn't open.
    pub offline: String,
    pub error: String,
    pub empty: String,
    pub rows: Vec<Row>,
}

fn row(plugin: &Plugin) -> Row {
    let (word, status) = match plugin.state.as_str() {
        "on" => ("On", Some(NodeStatus::Done)),
        "off" => ("Off", Some(NodeStatus::Idle)),
        "changed" => ("Changed", Some(NodeStatus::Stopped)),
        "broken" => ("Broken", Some(NodeStatus::Failed)),
        _ => ("Installed", None),
    };
    let note = match plugin.state.as_str() {
        "changed" => format!(
            "Its files changed, so it is off. Read it, then run \"agent-hub plugins enable {}\".",
            plugin.id
        ),
        "broken" => plugin.problem.clone(),
        _ => String::new(),
    };
    let parts: Vec<&str> = plugin.parts.iter().map(String::as_str).collect();
    Row {
        title: plugin.title.clone(),
        version: plugin.version.clone(),
        description: plugin.description.clone(),
        details: super::super::badge::joined(&[&parts[..], &[&plugin.source]].concat()),
        note,
        word,
        status,
    }
}

fn section(
    id: &str,
    title: &str,
    plugins: &[Plugin],
    error: &str,
    lead: &'static str,
    empty: String,
) -> Section {
    let on = plugins.iter().filter(|plugin| plugin.state == "on").count();
    let is_empty = plugins.is_empty();
    Section {
        id: id.to_owned(),
        title: title.to_owned(),
        count: if is_empty {
            String::new()
        } else {
            format!("{on} of {} on", plugins.len())
        },
        lead,
        offline: String::new(),
        error: error.to_owned(),
        empty: if is_empty && error.is_empty() {
            empty
        } else {
            String::new()
        },
        rows: plugins.iter().map(row).collect(),
    }
}

/// The parts of the page: Agent Hub first, then each connected app. `open` are the apps that are open now, or None while
/// nobody knows. Then none is called offline.
pub fn sections(data: &Plugins, open: Option<&[String]>) -> Vec<Section> {
    let nothing = "No plugins yet.".to_owned();
    let mut sections = vec![section(
        "hub",
        "Agent Hub",
        &data.hub,
        "",
        HUB_LEAD,
        nothing,
    )];
    for app in &data.apps {
        let title = &app.title;
        let empty = format!("{title} has no plugins.");
        let mut part = section(&app.id, title, &app.plugins, &app.error, "", empty);
        if open.is_some_and(|open| !open.contains(&app.id)) {
            part.offline =
                format!("Offline. {title} isn't open, so its plugins wait until you open it.");
        }
        sections.push(part);
    }
    sections
}

/// The line below the parts, or above them while there are none.
pub fn note(data: Option<&Plugins>, is_loading: bool, error: Option<&str>) -> String {
    match (error, data) {
        (Some(error), _) => format!("Could not list the plugins: {error}"),
        (None, None) if is_loading => "Asking your agent apps for their plugins…".to_owned(),
        (None, Some(data)) if data.apps.is_empty() => NO_APPS.to_owned(),
        _ => String::new(),
    }
}
