//! What the Settings page says and offers, as plain data. The browser page has the same rules in
//! `src/harness-hub/page/new-look/settings-model.js`, compared through `rust/fixtures/settings.json`.
//! The preset and its models are not here: they are on Presets & Pipeline, and the preset is in the top bar, too.

use crate::shell::settings::Action;
use hub_protocol::{HubSettings, OpenMode, ReopenMode, ShowMode, Theme, UpdateStatus};
use serde_json::{Value, json};

pub const UPDATES_TITLE: &str = "Updates";

const WINDOW_TITLE: &str = "Window";
const APPEARANCE_TITLE: &str = "Appearance";

pub type Options = &'static [(&'static str, &'static str)];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Row {
    pub key: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub options: Option<Options>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Section {
    pub title: &'static str,
    pub rows: &'static [Row],
}

const fn row(
    key: &'static str,
    label: &'static str,
    hint: &'static str,
    options: Option<Options>,
) -> Row {
    Row {
        key,
        label,
        hint,
        options,
    }
}

const OPEN_OPTIONS: Options = &[
    ("prompt", "When I prompt an agent"),
    ("helpers", "When helpers run"),
    ("never", "Only by hand"),
];
const REOPEN_OPTIONS: Options = &[
    ("new-chat", "Stay closed for that chat"),
    ("prompt", "Open again at my next prompt"),
];
const THEME_OPTIONS: Options = &[
    ("system", "Same as the system"),
    ("light", "Light"),
    ("dark", "Dark"),
];
const SHOW_OPTIONS: Options = &[
    ("task", "Current task"),
    ("active", "Running"),
    ("all", "All"),
];

const ROW_OPEN: Row = row(
    "open",
    "Open the window",
    "When Harness Hub opens by itself.",
    Some(OPEN_OPTIONS),
);
const ROW_REOPEN: Row = row(
    "reopen",
    "After I close it",
    "Whether it stays closed for that chat.",
    Some(REOPEN_OPTIONS),
);
const ROW_CLOSE_WITH_HARNESSES: Row = row(
    "closeWithHarnesses",
    "Close it with the last agent app",
    "Harness Hub closes once no agent app and no helper is running.",
    None,
);
const ROW_ALWAYS_ON_TOP: Row = row(
    "alwaysOnTop",
    "Always on top",
    "Keeps the window above your other windows.",
    None,
);
const ROW_THEME: Row = row(
    "theme",
    "Theme",
    "Light, dark, or whatever your system uses.",
    Some(THEME_OPTIONS),
);
const ROW_SHOW: Row = row(
    "show",
    "Show helpers",
    "Which helpers are on the canvas. The top bar has the same choice.",
    Some(SHOW_OPTIONS),
);
const ROW_MINIMAP: Row = row(
    "minimap",
    "Small map",
    "Appears in the corner of the canvas when some cards are out of view.",
    None,
);

static WINDOW_ALL: [Row; 4] = [
    ROW_OPEN,
    ROW_REOPEN,
    ROW_CLOSE_WITH_HARNESSES,
    ROW_ALWAYS_ON_TOP,
];
static WINDOW_WITHOUT_PIN: [Row; 3] = [ROW_OPEN, ROW_REOPEN, ROW_CLOSE_WITH_HARNESSES];
static APPEARANCE: [Row; 3] = [ROW_THEME, ROW_SHOW, ROW_MINIMAP];

/// The sections with a row for each setting. Only some systems can keep a window on top (`can_pin`).
pub fn sections(can_pin: bool) -> Vec<Section> {
    let window: &'static [Row] = if can_pin {
        &WINDOW_ALL
    } else {
        &WINDOW_WITHOUT_PIN
    };
    vec![
        Section {
            title: WINDOW_TITLE,
            rows: window,
        },
        Section {
            title: APPEARANCE_TITLE,
            rows: &APPEARANCE,
        },
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateState {
    None,
    Working,
    Ready,
    Warning,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ButtonText {
    pub text: String,
    pub is_off: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentHubRow {
    pub label: &'static str,
    pub hint: String,
    pub state: UpdateState,
    pub status: String,
    pub update: Option<ButtonText>,
    pub check: ButtonText,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentAppsRow {
    pub label: &'static str,
    pub hint: &'static str,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartRow {
    pub label: &'static str,
    pub hint: &'static str,
    pub button: ButtonText,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateRows {
    pub agent_hub: AgentHubRow,
    pub agent_apps: AgentAppsRow,
    pub restart: RestartRow,
}

const LOOKING: &str = "Looking for a new version…";
const UPDATING: &str = "Updating Harness Hub…";
const NEWEST: &str = "You have the newest version.";
const NOT_CHECKED: &str = "Not checked yet.";
const READY: &str = "A new version is ready.";
const READY_PREFIX: &str = "Version ";
const READY_SUFFIX: &str = " is ready.";
const UPDATE: &str = "Update";
const UPDATE_TO: &str = "Update to ";
const UPDATING_BUTTON: &str = "Updating…";
const CHECK: &str = "Check for updates";
const CHECKING: &str = "Checking…";
const RESTART: &str = "Restart";
const RESTARTING: &str = "Restarting…";
const AGENT_HUB_LABEL: &str = "Agent Hub";
const AGENT_HUB_HINT: &str = "Harness Hub looks for a new version when it opens.";
const AGENT_HUB_HINT_PREFIX: &str = "You have version ";
const AGENT_HUB_HINT_SUFFIX: &str = ". Harness Hub looks for a new one when it opens.";
const AGENT_APPS_LABEL: &str = "Agent apps";
const AGENT_APPS_HINT: &str =
    "Your connected agents are updated when Harness Hub opens. The manager has a switch for it.";
const RESTART_LABEL: &str = "Restart Harness Hub";
const RESTART_HINT: &str = "Opens the window again, with a fresh start of what runs behind it.";

fn text(value: &str) -> &str {
    // JavaScript's trim also takes the byte order mark away.
    value.trim_matches(|character: char| character.is_whitespace() || character == '\u{feff}')
}

fn newest(update: Option<&UpdateStatus>) -> String {
    let Some(update) = update else {
        return String::new();
    };
    let version = text(update.latest_version.as_deref().unwrap_or_default());
    if !version.is_empty() {
        return version.to_owned();
    }
    let tag = text(update.latest_tag.as_deref().unwrap_or_default());
    tag.strip_prefix('v').unwrap_or(tag).to_owned()
}

/// The three rows below [`UPDATES_TITLE`]. `busy` is "check", "update" or "restart" while the hub
/// does that, else `None`. A button is `None` when there is nothing to press, and `is_off` while it
/// has to wait.
pub fn update_rows(
    update: Option<&UpdateStatus>,
    version: &str,
    agent_apps: &str,
    busy: Option<&str>,
) -> UpdateRows {
    let busy = busy.unwrap_or_default();
    let installed = update
        .map(|status| text(&status.current_version))
        .filter(|version| !version.is_empty())
        .unwrap_or_else(|| text(version));
    let is_ready = update.is_some_and(|status| status.available);
    let newest = newest(update);
    let warning = update
        .and_then(|status| status.warning.as_deref())
        .map(text)
        .unwrap_or_default();
    let message = update
        .map(|status| text(&status.message))
        .unwrap_or_default();
    let is_checked = update
        .and_then(|status| status.checked_at)
        .is_some_and(|at| at != 0.0 && !at.is_nan());
    let (state, status) = if busy == "check" {
        (UpdateState::Working, LOOKING.to_owned())
    } else if busy == "update" {
        (UpdateState::Working, UPDATING.to_owned())
    } else if is_ready {
        let ready = if newest.is_empty() {
            READY.to_owned()
        } else {
            format!("{READY_PREFIX}{newest}{READY_SUFFIX}")
        };
        let status = if warning.is_empty() {
            ready
        } else {
            format!("{ready} {warning}")
        };
        (UpdateState::Ready, status)
    } else if !warning.is_empty() {
        (UpdateState::Warning, warning.to_owned())
    } else if !message.is_empty() {
        (UpdateState::None, message.to_owned())
    } else if is_checked {
        (UpdateState::Done, NEWEST.to_owned())
    } else {
        (UpdateState::None, NOT_CHECKED.to_owned())
    };
    let is_off = !busy.is_empty();
    let hint = if installed.is_empty() {
        AGENT_HUB_HINT.to_owned()
    } else {
        format!("{AGENT_HUB_HINT_PREFIX}{installed}{AGENT_HUB_HINT_SUFFIX}")
    };
    let apps = text(agent_apps);
    let apps_status = if apps.is_empty() {
        NOT_CHECKED.to_owned()
    } else {
        apps.to_owned()
    };
    UpdateRows {
        agent_hub: AgentHubRow {
            label: AGENT_HUB_LABEL,
            hint,
            state,
            status,
            update: is_ready.then(|| ButtonText {
                text: if busy == "update" {
                    UPDATING_BUTTON.to_owned()
                } else if newest.is_empty() {
                    UPDATE.to_owned()
                } else {
                    format!("{UPDATE_TO}{newest}")
                },
                is_off,
            }),
            check: ButtonText {
                text: if busy == "check" {
                    CHECKING.to_owned()
                } else {
                    CHECK.to_owned()
                },
                is_off,
            },
        },
        agent_apps: AgentAppsRow {
            label: AGENT_APPS_LABEL,
            hint: AGENT_APPS_HINT,
            status: apps_status,
        },
        restart: RestartRow {
            label: RESTART_LABEL,
            hint: RESTART_HINT,
            button: ButtonText {
                text: if busy == "restart" {
                    RESTARTING.to_owned()
                } else {
                    RESTART.to_owned()
                },
                is_off,
            },
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Current {
    Choice(&'static str),
    Flag(bool),
}

/// What the setting `key` is now: the chosen value of a list, or whether a switch is on.
pub fn current(settings: &HubSettings, key: &str) -> Option<Current> {
    Some(match key {
        "open" => Current::Choice(match settings.open {
            OpenMode::Prompt => "prompt",
            OpenMode::Helpers => "helpers",
            OpenMode::Never => "never",
        }),
        "reopen" => Current::Choice(match settings.reopen {
            ReopenMode::NewChat => "new-chat",
            ReopenMode::Prompt => "prompt",
        }),
        "closeWithHarnesses" => Current::Flag(settings.close_with_harnesses),
        "alwaysOnTop" => Current::Flag(settings.always_on_top),
        "theme" => Current::Choice(match settings.theme {
            Theme::System => "system",
            Theme::Light => "light",
            Theme::Dark => "dark",
        }),
        "show" => Current::Choice(match settings.show {
            ShowMode::Task => "task",
            ShowMode::Active => "active",
            ShowMode::All => "all",
        }),
        "minimap" => Current::Flag(settings.minimap),
        _ => return None,
    })
}

/// The setting `key` with a new value; booleans stay booleans.
pub fn patch(key: &str, value: Value) -> Action {
    Action::Patch(json!({ key: value }))
}
