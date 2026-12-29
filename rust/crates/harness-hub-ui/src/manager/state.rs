//! Pure manager state: parsed status and events, clicks, confirmations, cleanup and requests.

use super::client::{Call, Reply};
use super::process::is_cleanup_plan_id;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

const POLL_INTERVAL_MS: f64 = 1500.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum Page {
    #[default]
    Overview,
    Agents,
    Maintenance,
    Settings,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) enum Phase {
    #[default]
    Starting,
    Ready,
    Failed(String),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct RuntimeStatus {
    pub(crate) requested: String,
    pub(crate) effective: String,
    pub(crate) unavailable: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ClientInfo {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) installed: bool,
    pub(crate) can_install: bool,
    pub(crate) docs: String,
    pub(crate) sign_in: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Progress {
    pub(crate) step: String,
    pub(crate) elapsed_ms: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ReaProvider {
    pub(crate) id: String,
    pub(crate) available: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ReaPendingReview {
    pub(crate) version: String,
    pub(crate) reason: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ReaStatus {
    pub(crate) enabled: bool,
    pub(crate) managed_by: String,
    pub(crate) active_version: Option<String>,
    pub(crate) previous_version: Option<String>,
    pub(crate) pinned_version: Option<String>,
    pub(crate) auto_update: bool,
    pub(crate) node_ok: bool,
    pub(crate) node_message: String,
    pub(crate) pending_activation: Option<String>,
    pub(crate) pending_review: Option<ReaPendingReview>,
    pub(crate) providers: Vec<ReaProvider>,
    pub(crate) last_error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Status {
    pub(crate) notifications: bool,
    pub(crate) auto_launch: bool,
    pub(crate) auto_update: bool,
    pub(crate) app_supported: bool,
    pub(crate) app_installed: bool,
    pub(crate) first_run: bool,
    pub(crate) version: String,
    pub(crate) platform: String,
    pub(crate) projects_dir: String,
    pub(crate) runtime: Option<RuntimeStatus>,
    pub(crate) clients: Vec<ClientInfo>,
    pub(crate) rea: Option<ReaStatus>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Event {
    pub(crate) id: String,
    pub(crate) message: String,
    pub(crate) status: String,
    pub(crate) plan_id: Option<String>,
}

impl Event {
    pub(crate) fn is_warning(&self) -> bool {
        self.status == "warning"
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CleanupQuestion {
    pub(crate) plan_id: String,
    pub(crate) items: Vec<Event>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Dialog {
    Confirm(ConfirmKind),
    Cleanup(CleanupQuestion),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NextStep {
    pub(crate) warning: bool,
    pub(crate) text: String,
    pub(crate) link: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConfirmKind {
    Update,
    Install,
    Repair,
    Rollback,
    Uninstall,
    Setup,
    SetupAgents,
    ReaRollback,
    ReaRemove,
}

impl ConfirmKind {
    fn wording(self) -> (&'static str, &'static str) {
        match self {
            Self::Update => ("Apply update", "Apply update"),
            Self::Install => ("Install integrations", "Install"),
            Self::Repair => ("Repair integrations", "Repair"),
            Self::Rollback => ("Roll back the last change", "Roll back"),
            Self::Uninstall => ("Uninstall integrations", "Uninstall"),
            Self::Setup => ("Set up Agent Hub", "Set up Agent Hub"),
            Self::SetupAgents => ("Install selected agents", "Install selected agents"),
            Self::ReaRollback => ("Roll back REA to the previous version", "Roll back REA"),
            Self::ReaRemove => (
                "Remove REA and its manager-created registrations",
                "Remove REA",
            ),
        }
    }

    pub(crate) fn question(self) -> String {
        format!(
            "{}? This can change your local installation.",
            self.wording().0
        )
    }

    pub(crate) fn confirm_label(self) -> &'static str {
        self.wording().1
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ButtonId {
    Doctor,
    CheckUpdate,
    PreviewUpdate,
    Ask(ConfirmKind),
    Cleanup,
    Notifications(bool),
    AutoLaunch(bool),
    AutoUpdate(bool),
    ReaInstall,
    ReaCheck,
    ReaRollback,
    ReaRemove,
    ReaAutoUpdate(bool),
    Variant,
    Terminal,
    AppToggle,
    SetupSubmit,
    CleanupKeep,
    CleanupRemove,
    Confirm,
    Cancel,
    Retry,
    OpenManager,
}

#[derive(Debug, Clone, PartialEq)]
enum ActionKind {
    Doctor,
    Check,
    Update(bool),
    Install,
    Repair,
    Cleanup(bool, Option<String>),
    Rollback,
    Uninstall,
    Notifications {
        on: bool,
        before: bool,
    },
    AutoLaunch {
        on: bool,
        before: bool,
    },
    AutoUpdate {
        on: bool,
        before: bool,
    },
    Rea {
        kind: ReaActionKind,
        before_auto: Option<bool>,
    },
    Variant(String),
    Terminal,
    App(bool),
    Setup(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReaActionKind {
    Install,
    Check,
    Rollback,
    Remove,
    Settings,
}

impl ReaActionKind {
    fn word(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Check => "check",
            Self::Rollback => "rollback",
            Self::Remove => "remove",
            Self::Settings => "settings",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum CallKind {
    StatusInitial,
    StatusRefresh,
    Poll(u64),
    Action(ActionKind),
}

#[derive(Debug, Clone, PartialEq)]
struct Busy {
    action_id: u64,
    started_ms: f64,
    step: String,
}

#[derive(Debug, Default)]
pub(crate) struct ManagerState {
    pub(crate) phase: Phase,
    pub(crate) page: Page,
    pub(crate) status: Option<Status>,
    pub(crate) results_title: String,
    pub(crate) events: Vec<Event>,
    pub(crate) error: Option<String>,
    busy: Option<Busy>,
    pub(crate) dialog: Option<Dialog>,
    dialog_focus: bool,
    pending_cleanup: Option<CleanupQuestion>,
    pub(crate) update_available: bool,
    pub(crate) variant_choice: String,
    pub(crate) keep_local: bool,
    pub(crate) include_embeddings: bool,
    pub(crate) meaning_search: bool,
    pub(crate) projects_input: String,
    pub(crate) terminal_input: String,
    pub(crate) terminal_touched: bool,
    pub(crate) terminal_note: Option<String>,
    pub(crate) rea_version: String,
    pub(crate) rea_version_touched: bool,
    pub(crate) rea_pin: bool,
    pub(crate) rea_auto_update: bool,
    pub(crate) show_setup: bool,
    setup_selected: Option<Vec<String>>,
    awaiting_setup_status: bool,
    selected: BTreeSet<String>,
    next_id: u64,
    latest_status: Option<u64>,
    pending: BTreeMap<u64, CallKind>,
    outbox: Vec<Call>,
    booted: bool,
    retry_requested: bool,
    last_poll_ms: f64,
}

impl ManagerState {
    pub(crate) fn new() -> Self {
        Self {
            variant_choice: "auto".to_string(),
            rea_version: "7.2.0".to_string(),
            rea_auto_update: true,
            next_id: 1,
            ..Self::default()
        }
    }

    pub(crate) fn on_ready(&mut self) {
        self.phase = Phase::Ready;
        if !self.booted {
            self.booted = true;
            self.error = None;
            self.queue_status(CallKind::StatusInitial);
        }
    }

    pub(crate) fn fail(&mut self, message: String) {
        self.phase = Phase::Failed(message);
        self.busy = None;
        self.dialog = None;
        self.dialog_focus = false;
        self.pending_cleanup = None;
        self.awaiting_setup_status = false;
        self.setup_selected = None;
        self.error = None;
    }

    pub(crate) fn on_process_ended(&mut self) {
        let message = match &self.phase {
            Phase::Failed(_) => return,
            Phase::Starting => "The manager service stopped before it was ready.",
            Phase::Ready => "The manager service stopped.",
        };
        self.fail(message.to_string());
    }

    pub(crate) fn take_retry(&mut self) -> bool {
        std::mem::take(&mut self.retry_requested)
    }

    pub(crate) fn take_outbox(&mut self) -> Vec<Call> {
        std::mem::take(&mut self.outbox)
    }

    pub(crate) fn is_loading(&self) -> bool {
        matches!(self.phase, Phase::Ready)
            && self
                .pending
                .values()
                .any(|kind| matches!(kind, CallKind::StatusInitial))
    }

    fn status_pending(&self) -> bool {
        self.pending
            .values()
            .any(|kind| matches!(kind, CallKind::StatusInitial | CallKind::StatusRefresh))
    }

    pub(crate) fn controls_enabled(&self) -> bool {
        matches!(self.phase, Phase::Ready)
            && self.busy.is_none()
            && !self.status_pending()
            && self.dialog.is_none()
    }

    pub(crate) fn take_dialog_focus(&mut self) -> bool {
        std::mem::take(&mut self.dialog_focus)
    }

    pub(crate) fn is_selected(&self, id: &str) -> bool {
        self.selected.contains(id)
    }

    pub(crate) fn set_selected(&mut self, id: &str, selected: bool) {
        if selected {
            self.selected.insert(id.to_string());
        } else {
            self.selected.remove(id);
        }
    }

    pub(crate) fn selected_ids(&self) -> Vec<String> {
        let Some(status) = &self.status else {
            return Vec::new();
        };
        status
            .clients
            .iter()
            .filter(|c| !c.installed && c.can_install && self.selected.contains(&c.id))
            .map(|c| c.id.clone())
            .collect()
    }

    pub(crate) fn is_busy(&self) -> bool {
        self.busy.is_some()
    }

    pub(crate) fn progress_text(&self, now_ms: f64) -> Option<String> {
        let busy = self.busy.as_ref()?;
        let step = if busy.step.is_empty() {
            "Working"
        } else {
            busy.step.as_str()
        };
        Some(format!(
            "{step} · {}",
            format_elapsed(now_ms - busy.started_ms)
        ))
    }

    pub(crate) fn repaint_after(&self, now_ms: f64) -> Option<Duration> {
        let busy = self.busy.as_ref()?;
        let elapsed = (now_ms - busy.started_ms).max(0.0);
        let next_second = 1000.0 - elapsed % 1000.0;
        let next_poll = (self.last_poll_ms + POLL_INTERVAL_MS - now_ms).max(0.0);
        Some(Duration::from_secs_f64(next_second.min(next_poll) / 1000.0))
    }

    pub(crate) fn ordered_events(&self) -> Vec<&Event> {
        let warnings = self.events.iter().filter(|event| event.is_warning());
        let rest = self.events.iter().filter(|event| !event.is_warning());
        warnings.chain(rest).collect()
    }

    pub(crate) fn show_next_steps(&self) -> bool {
        self.setup_selected.is_some() && !self.awaiting_setup_status
    }

    pub(crate) fn next_steps(&self) -> Vec<NextStep> {
        let selected = self.setup_selected.as_deref().unwrap_or(&[]);
        let mut steps = Vec::new();
        let mut push = |warning: bool, text: String, link: Option<String>| {
            steps.push(NextStep {
                warning,
                text,
                link,
            })
        };
        if let Some(status) = &self.status {
            if status.clients.iter().filter(|c| c.installed).count() < 2 {
                push(
                    true,
                    "Agent Hub needs at least two agents. Choose Open manager, then Add an agent."
                        .to_string(),
                    None,
                );
            }
            for c in status.clients.iter().filter(|c| c.installed) {
                let sign_in = if c.sign_in.is_empty() {
                    &c.id
                } else {
                    &c.sign_in
                };
                push(
                    false,
                    format!("{}: open a NEW terminal and run {sign_in}.", c.title),
                    None,
                );
            }
            for c in status
                .clients
                .iter()
                .filter(|c| selected.iter().any(|id| id == &c.id) && !c.installed)
            {
                push(
                    true,
                    format!(
                        "{} could not be installed. Install it from {}.",
                        c.title, c.docs
                    ),
                    is_https_url(&c.docs).then(|| c.docs.clone()),
                );
            }
        }
        push(
            false,
            "Restart your agent apps so they load the new settings.".to_string(),
            None,
        );
        push(
            false,
            "Approve the hook prompts in each agent (Codex: /hooks).".to_string(),
            None,
        );
        steps
    }

    pub(crate) fn tick(&mut self, now_ms: f64) {
        let Some(action_id) = self.busy.as_ref().map(|busy| busy.action_id) else {
            return;
        };
        if now_ms - self.last_poll_ms < POLL_INTERVAL_MS
            || self
                .pending
                .values()
                .any(|kind| matches!(kind, CallKind::Poll(id) if *id == action_id))
        {
            return;
        }
        self.last_poll_ms = now_ms;
        self.queue(CallKind::Poll(action_id), json!({"action":"progress"}));
    }

    pub(crate) fn click(&mut self, button: ButtonId, now_ms: f64) -> bool {
        if let Phase::Failed(_) = &self.phase {
            return button == ButtonId::Retry && self.retry();
        }
        if !matches!(self.phase, Phase::Ready) || self.busy.is_some() || self.status_pending() {
            return false;
        }
        if let Some(dialog) = self.dialog.take() {
            let result = match (dialog, button) {
                (Dialog::Confirm(_), ButtonId::Cancel) => true,
                (Dialog::Confirm(kind), ButtonId::Confirm) => {
                    self.dialog_focus = false;
                    return self.begin_confirmed(kind, now_ms);
                }
                (Dialog::Cleanup(_), ButtonId::CleanupKeep) => true,
                (Dialog::Cleanup(question), ButtonId::CleanupRemove) => {
                    self.dialog_focus = false;
                    return self
                        .start_action(ActionKind::Cleanup(true, Some(question.plan_id)), now_ms);
                }
                (dialog, _) => {
                    self.dialog = Some(dialog);
                    return false;
                }
            };
            self.dialog_focus = false;
            return result;
        }
        match button {
            ButtonId::Doctor => self.start_action(ActionKind::Doctor, now_ms),
            ButtonId::CheckUpdate => self.start_action(ActionKind::Check, now_ms),
            ButtonId::PreviewUpdate => self.start_action(ActionKind::Update(true), now_ms),
            ButtonId::Ask(kind) => self.open_confirm(kind),
            ButtonId::Cleanup => self.start_action(ActionKind::Cleanup(false, None), now_ms),
            ButtonId::Notifications(on) => {
                let before = self.status.as_ref().is_some_and(|s| s.notifications);
                if let Some(status) = &mut self.status {
                    status.notifications = on;
                }
                self.start_action(ActionKind::Notifications { on, before }, now_ms)
            }
            ButtonId::AutoLaunch(on) => {
                let before = self.status.as_ref().is_some_and(|s| s.auto_launch);
                if let Some(status) = &mut self.status {
                    status.auto_launch = on;
                }
                self.start_action(ActionKind::AutoLaunch { on, before }, now_ms)
            }
            ButtonId::AutoUpdate(on) => {
                let before = self.status.as_ref().is_some_and(|s| s.auto_update);
                if let Some(status) = &mut self.status {
                    status.auto_update = on;
                }
                self.start_action(ActionKind::AutoUpdate { on, before }, now_ms)
            }
            ButtonId::ReaInstall => self.start_action(
                ActionKind::Rea {
                    kind: ReaActionKind::Install,
                    before_auto: None,
                },
                now_ms,
            ),
            ButtonId::ReaCheck => self.start_action(
                ActionKind::Rea {
                    kind: ReaActionKind::Check,
                    before_auto: None,
                },
                now_ms,
            ),
            ButtonId::ReaRollback => self.open_confirm(ConfirmKind::ReaRollback),
            ButtonId::ReaRemove => self.open_confirm(ConfirmKind::ReaRemove),
            ButtonId::ReaAutoUpdate(on) => {
                let before = self
                    .status
                    .as_ref()
                    .and_then(|status| status.rea.as_ref())
                    .map(|rea| rea.auto_update)
                    .unwrap_or(true);
                self.rea_auto_update = on;
                if let Some(rea) = self.status.as_mut().and_then(|status| status.rea.as_mut()) {
                    rea.auto_update = on;
                }
                self.start_action(
                    ActionKind::Rea {
                        kind: ReaActionKind::Settings,
                        before_auto: Some(before),
                    },
                    now_ms,
                )
            }
            ButtonId::Variant => {
                let setting = normalize_mode(&self.variant_choice).to_string();
                self.start_action(ActionKind::Variant(setting), now_ms)
            }
            ButtonId::Terminal => self.start_action(ActionKind::Terminal, now_ms),
            ButtonId::AppToggle => {
                let install = match &self.status {
                    Some(s) if s.app_supported => !s.app_installed,
                    _ => return false,
                };
                self.start_action(ActionKind::App(install), now_ms)
            }
            ButtonId::SetupSubmit => self.open_confirm(if self.show_setup {
                ConfirmKind::Setup
            } else {
                ConfirmKind::SetupAgents
            }),
            ButtonId::OpenManager => {
                self.show_setup = false;
                self.setup_selected = None;
                self.awaiting_setup_status = false;
                self.page = Page::Overview;
                self.error = None;
                self.start_action(ActionKind::Doctor, now_ms)
            }
            ButtonId::CleanupKeep
            | ButtonId::CleanupRemove
            | ButtonId::Confirm
            | ButtonId::Cancel
            | ButtonId::Retry => false,
        }
    }

    pub(crate) fn on_reply(&mut self, now_ms: f64, id: u64, result: Result<Reply, String>) {
        let Some(kind) = self.pending.remove(&id) else {
            return;
        };
        if let CallKind::Poll(action_id) = &kind {
            if self
                .busy
                .as_ref()
                .is_some_and(|busy| busy.action_id == *action_id)
                && let Ok(Reply {
                    status: 200,
                    body: Some(body),
                }) = result
                && let Some(progress) = parse_progress(&body)
            {
                self.apply_progress(now_ms, progress);
            }
            return;
        }
        if matches!(kind, CallKind::StatusInitial | CallKind::StatusRefresh)
            && self.latest_status != Some(id)
        {
            return;
        }
        let reply = match result
            .map_err(|message| (message, Vec::new()))
            .and_then(read_reply)
        {
            Ok(reply) => reply,
            Err((message, events)) => return self.handle_failure(kind, message, events),
        };
        match (kind, reply) {
            (CallKind::Action(action), Value::Array(events)) => {
                self.handle_action_success(action, parse_events(&events));
            }
            (CallKind::StatusInitial, status @ Value::Object(_)) => {
                self.apply_status(Status::parse(&status), true, now_ms);
            }
            (CallKind::StatusRefresh, status @ Value::Object(_)) => {
                self.apply_status(Status::parse(&status), false, now_ms);
            }
            (kind, _) => self.handle_failure(kind, INVALID_ANSWER.to_string(), Vec::new()),
        }
    }

    fn open_confirm(&mut self, kind: ConfirmKind) -> bool {
        self.dialog = Some(Dialog::Confirm(kind));
        self.dialog_focus = true;
        true
    }

    fn begin_confirmed(&mut self, kind: ConfirmKind, now_ms: f64) -> bool {
        let action = match kind {
            ConfirmKind::Update => ActionKind::Update(false),
            ConfirmKind::Install => ActionKind::Install,
            ConfirmKind::Repair => ActionKind::Repair,
            ConfirmKind::Rollback => ActionKind::Rollback,
            ConfirmKind::Uninstall => ActionKind::Uninstall,
            ConfirmKind::Setup | ConfirmKind::SetupAgents => ActionKind::Setup(self.selected_ids()),
            ConfirmKind::ReaRollback => ActionKind::Rea {
                kind: ReaActionKind::Rollback,
                before_auto: None,
            },
            ConfirmKind::ReaRemove => ActionKind::Rea {
                kind: ReaActionKind::Remove,
                before_auto: None,
            },
        };
        self.start_action(action, now_ms)
    }

    fn start_action(&mut self, action: ActionKind, now_ms: f64) -> bool {
        if self.busy.is_some() || !matches!(self.phase, Phase::Ready) || self.status_pending() {
            return false;
        }
        self.error = None;
        self.dialog = None;
        self.dialog_focus = false;
        self.pending_cleanup = None;
        if matches!(&action, ActionKind::Setup(_)) {
            self.setup_selected = None;
            self.awaiting_setup_status = false;
        }
        self.events.clear();
        self.results_title = "Working…".to_string();
        let platform = self
            .status
            .as_ref()
            .map(|status| status.platform.as_str())
            .unwrap_or("win32");
        let step = action_step(&action, platform).to_string();
        let payload = self.payload_for(&action);
        let action_id = self.queue(CallKind::Action(action), payload);
        self.busy = Some(Busy {
            action_id,
            started_ms: now_ms,
            step,
        });
        self.last_poll_ms = now_ms;
        true
    }

    fn payload_for(&self, action: &ActionKind) -> Value {
        let flags = |name: &str| {
            json!({
                "action": name,
                "local": self.keep_local,
                "embeddings": self.include_embeddings
            })
        };
        let on_off = |on: bool| if on { "on" } else { "off" };
        match action {
            ActionKind::Doctor => json!({"action":"doctor"}),
            ActionKind::Check => json!({"action":"check"}),
            ActionKind::Update(true) => {
                let mut payload = flags("update");
                payload["dryRun"] = json!(true);
                payload
            }
            ActionKind::Update(false) => flags("update"),
            ActionKind::Install => flags("install"),
            ActionKind::Repair => flags("repair"),
            ActionKind::Cleanup(false, _) => json!({"action":"cleanup","dryRun":true}),
            ActionKind::Cleanup(true, plan_id) => json!({
                "action":"cleanup",
                "confirmed":true,
                "planId": plan_id.as_deref().unwrap_or("")
            }),
            ActionKind::Rollback => json!({"action":"rollback"}),
            ActionKind::Uninstall => json!({"action":"uninstall"}),
            ActionKind::Notifications { on, .. } => {
                json!({"action":"notifications","setting":on_off(*on)})
            }
            ActionKind::AutoLaunch { on, .. } => {
                json!({"action":"autolaunch","setting":on_off(*on)})
            }
            ActionKind::AutoUpdate { on, .. } => {
                json!({"action":"autoupdate","setting":on_off(*on)})
            }
            ActionKind::Rea { kind, .. } => {
                let mut payload = json!({"action":"rea","reaAction":kind.word()});
                if matches!(kind, ReaActionKind::Install | ReaActionKind::Settings) {
                    let version = self.rea_version.trim();
                    if !version.is_empty() {
                        payload["version"] = json!(version);
                    }
                    payload["pin"] = json!(self.rea_pin);
                    payload["autoUpdate"] = json!(self.rea_auto_update);
                }
                payload
            }
            ActionKind::Variant(setting) => json!({"action":"variant","setting":setting}),
            ActionKind::Terminal if self.terminal_input.trim().is_empty() => {
                json!({"action":"terminal"})
            }
            ActionKind::Terminal => {
                let folder = self.terminal_input.trim();
                json!({"action":"terminal","projectsDir":folder})
            }
            ActionKind::App(install) => json!({
                "action":"app",
                "setting":if *install {"install"} else {"remove"}
            }),
            ActionKind::Setup(selected_ids) => json!({
                "action":"setup",
                "clients":selected_ids,
                "projectsDir":self.projects_input.trim(),
                "embeddings":self.meaning_search
            }),
        }
    }

    fn queue(&mut self, kind: CallKind, payload: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.pending.insert(id, kind);
        self.outbox.push(Call { id, payload });
        id
    }

    fn queue_status(&mut self, kind: CallKind) {
        let id = self.queue(kind, json!({"action":"status"}));
        self.latest_status = Some(id);
    }

    pub(crate) fn request_status(&mut self) {
        if matches!(self.phase, Phase::Ready) {
            self.queue_status(CallKind::StatusRefresh);
        }
    }

    fn apply_status(&mut self, status: Status, initial: bool, now_ms: f64) {
        let first_run = status.first_run;
        let requested = status
            .runtime
            .as_ref()
            .map(|r| r.requested.clone())
            .unwrap_or_else(|| "auto".to_string());
        self.variant_choice = normalize_mode(&requested).to_string();
        if !self.terminal_touched {
            self.terminal_input = status.projects_dir.clone();
        }
        if let Some(rea) = status.rea.as_ref() {
            if !self.rea_version_touched {
                self.rea_version = rea
                    .active_version
                    .clone()
                    .or_else(|| rea.pinned_version.clone())
                    .unwrap_or_else(|| "7.2.0".to_owned());
            }
            self.rea_pin = rea.pinned_version.is_some();
            self.rea_auto_update = rea.auto_update;
        }
        self.status = Some(status);
        if let Some(status) = &self.status {
            self.selected.retain(|id| {
                status
                    .clients
                    .iter()
                    .any(|c| &c.id == id && !c.installed && c.can_install)
            });
        }
        if initial {
            self.show_setup = first_run;
            self.setup_selected = None;
            self.awaiting_setup_status = false;
            if first_run {
                self.page = Page::Overview;
            } else {
                self.start_action(ActionKind::Doctor, now_ms);
            }
        } else if self.awaiting_setup_status {
            self.awaiting_setup_status = false;
        }
        self.show_pending_cleanup();
    }

    fn apply_progress(&mut self, now_ms: f64, progress: Progress) {
        let Some(busy) = &mut self.busy else {
            return;
        };
        busy.step = progress.step;
        if let Some(elapsed) = progress.elapsed_ms {
            busy.started_ms = now_ms - elapsed;
        }
    }

    fn handle_action_success(&mut self, action: ActionKind, events: Vec<Event>) {
        self.busy = None;
        let has_warning = events.iter().any(Event::is_warning);
        let has_available = events.iter().any(|e| e.status == "available");
        let offers_cleanup = matches!(
            action,
            ActionKind::Setup(_)
                | ActionKind::Install
                | ActionKind::Update(false)
                | ActionKind::Cleanup(false, _)
        );
        self.pending_cleanup = offers_cleanup.then(|| cleanup_question(&events)).flatten();
        if matches!(action, ActionKind::Check | ActionKind::Update(false)) {
            self.update_available = has_available;
        }
        match &action {
            ActionKind::Terminal => {
                let note = events
                    .iter()
                    .find(|e| e.id == "terminal" && !e.message.is_empty())
                    .map(|e| e.message.clone())
                    .unwrap_or_else(|| "Opened a terminal window.".to_string());
                self.terminal_note = Some(note);
            }
            ActionKind::Setup(selected_ids) => {
                self.setup_selected = Some(selected_ids.clone());
                self.awaiting_setup_status = true;
            }
            _ => {}
        }
        self.results_title = match &action {
            ActionKind::Variant(_) => "Runtime variant saved",
            ActionKind::Terminal => "Terminal opened",
            ActionKind::Setup(_) if !has_warning => "Setup complete",
            _ if has_warning => "Review warnings",
            _ => action_title(&action),
        }
        .to_string();
        self.events = events;
        self.request_status();
    }

    fn handle_failure(&mut self, kind: CallKind, message: String, events: Vec<Event>) {
        match kind {
            CallKind::StatusInitial => self.error = Some(message),
            CallKind::StatusRefresh => {
                self.error = Some(message);
                if self.awaiting_setup_status {
                    // Like the page: the setup list gives way to what the failed refresh returned.
                    self.awaiting_setup_status = false;
                    self.setup_selected = None;
                    self.results_title = "Setup stopped".to_string();
                    self.events = events;
                }
                self.show_pending_cleanup();
            }
            CallKind::Action(action) => {
                self.busy = None;
                self.error = Some(message);
                self.events = events;
                if let Some(status) = &mut self.status {
                    match &action {
                        ActionKind::Notifications { before, .. } => {
                            status.notifications = *before;
                        }
                        ActionKind::AutoLaunch { before, .. } => status.auto_launch = *before,
                        ActionKind::AutoUpdate { before, .. } => status.auto_update = *before,
                        ActionKind::Rea {
                            before_auto: Some(before),
                            ..
                        } => {
                            self.rea_auto_update = *before;
                            if let Some(rea) = status.rea.as_mut() {
                                rea.auto_update = *before;
                            }
                        }
                        _ => {}
                    }
                }
                self.results_title = if matches!(action, ActionKind::Setup(_)) {
                    "Setup stopped"
                } else {
                    "Action stopped"
                }
                .to_string();
            }
            CallKind::Poll(_) => {}
        }
    }

    fn show_pending_cleanup(&mut self) {
        if let Some(cleanup) = self.pending_cleanup.take() {
            self.dialog = Some(Dialog::Cleanup(cleanup));
            self.dialog_focus = true;
        }
    }

    fn retry(&mut self) -> bool {
        *self = Self {
            phase: Phase::Starting,
            retry_requested: true,
            ..Self::new()
        };
        true
    }
}

const INVALID_ANSWER: &str = "The manager sent an invalid answer.";

/// The body of a good answer, or the failure sentence with the events that came with it.
fn read_reply(reply: Reply) -> Result<Value, (String, Vec<Event>)> {
    let failure = |message: &str| Err((message.to_string(), Vec::new()));
    if reply.status == 409 {
        return failure("Another action is already running.");
    }
    if let Some(error) = reply.body.as_ref().and_then(|body| body.get("error"))
        && let Some(message) = error.as_str().filter(|message| !message.is_empty())
    {
        let events = reply.body.as_ref().and_then(|body| body.get("events"));
        return Err((
            message.chars().take(300).collect(),
            events
                .and_then(Value::as_array)
                .map_or_else(Vec::new, |list| parse_events(list)),
        ));
    }
    match reply.body {
        _ if reply.status != 200 => {
            failure(&format!("The manager answered HTTP {}.", reply.status))
        }
        Some(body) => Ok(body),
        None => failure(INVALID_ANSWER),
    }
}

fn action_step(action: &ActionKind, platform: &str) -> &'static str {
    match action {
        ActionKind::Doctor => "Checking installation",
        ActionKind::Check => "Checking for updates",
        ActionKind::Update(_) => "Updating Agent Hub",
        ActionKind::Install => "Installing integrations",
        ActionKind::Repair => "Repairing integrations",
        ActionKind::Cleanup(true, _) => "Removing old files",
        ActionKind::Cleanup(false, _) => "Checking old files",
        ActionKind::Rollback => "Rolling back the last change",
        ActionKind::Uninstall => "Removing integrations",
        ActionKind::Notifications { .. } => "Saving notification preference",
        ActionKind::AutoLaunch { .. } => "Saving automatic opening",
        ActionKind::AutoUpdate { .. } => "Saving automatic updates",
        ActionKind::Rea { kind, .. } => match kind {
            ReaActionKind::Install => "Installing Reverse Engineer Anything (REA)",
            ReaActionKind::Check => "Checking for Reverse Engineer Anything (REA) updates",
            ReaActionKind::Rollback => "Rolling back Reverse Engineer Anything (REA)",
            ReaActionKind::Remove => "Removing Reverse Engineer Anything (REA)",
            ReaActionKind::Settings => "Saving Reverse Engineer Anything (REA) settings",
        },
        ActionKind::Variant(_) => "Saving runtime variant",
        ActionKind::Terminal => "Opening terminal",
        ActionKind::App(_) => match platform {
            "darwin" => "Changing the Applications folder app",
            "linux" => "Changing the app menu entry",
            _ => "Changing the Start menu entry",
        },
        ActionKind::Setup(ids) if !ids.is_empty() => "Installing selected agents",
        ActionKind::Setup(_) => "Installing Agent Hub integrations",
    }
}

fn action_title(action: &ActionKind) -> &'static str {
    match action {
        ActionKind::Doctor => "Installation report",
        ActionKind::Check => "Update check",
        ActionKind::Update(true) => "Planned changes",
        ActionKind::Update(false) => "Update complete",
        ActionKind::Cleanup(true, _) => "Cleanup complete",
        ActionKind::Cleanup(false, _) => "Cleanup preview",
        ActionKind::Rollback => "Rollback complete",
        ActionKind::Uninstall => "Integrations removed",
        ActionKind::Rea { kind, .. } => match kind {
            ReaActionKind::Install => "REA installed",
            ReaActionKind::Check => "REA update check",
            ReaActionKind::Rollback => "REA rollback complete",
            ReaActionKind::Remove => "REA removed",
            ReaActionKind::Settings => "REA settings saved",
        },
        _ => "Operation complete",
    }
}

fn cleanup_question(events: &[Event]) -> Option<CleanupQuestion> {
    let items: Vec<Event> = events
        .iter()
        .filter(|e| e.id == "cleanup" && e.status == "planned")
        .cloned()
        .collect();
    let plan_id = items.first()?.plan_id.clone()?;
    Some(CleanupQuestion { plan_id, items })
}

pub(crate) fn format_elapsed(ms: f64) -> String {
    let total = (ms.max(0.0) / 1000.0).floor() as u64;
    format!("{}:{:02}", total / 60, total % 60)
}

pub(crate) fn normalize_mode(mode: &str) -> &'static str {
    match mode {
        "js" => "js",
        "rust" => "rust",
        _ => "auto",
    }
}

pub(crate) fn mode_name(mode: &str) -> &'static str {
    match mode {
        "js" => "JavaScript",
        "rust" => "Rust",
        _ => "Auto",
    }
}

pub(crate) fn is_https_url(url: &str) -> bool {
    url.starts_with("https://")
        && url.len() > 8
        && url.len() <= 2000
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub(crate) fn event_status_word(status: &str) -> &'static str {
    match status {
        "warning" => "Warning",
        "planned" => "Planned",
        "available" => "Available",
        "restart" => "Restart",
        _ => "Info",
    }
}

fn parse_events(list: &[Value]) -> Vec<Event> {
    list.iter().filter_map(parse_event).collect()
}

fn parse_event(value: &Value) -> Option<Event> {
    let o = value.as_object()?;
    let id = o.get("id").and_then(Value::as_str).unwrap_or("");
    let raw = o.get("message").and_then(Value::as_str).unwrap_or("");
    let message: String = raw.chars().take(2000).collect();
    if id.is_empty() && message.is_empty() {
        return None;
    }
    let status = o
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("info");
    let plan_id = o
        .get("planId")
        .and_then(Value::as_str)
        .filter(|s| is_cleanup_plan_id(s));
    Some(Event {
        id: id.to_string(),
        message,
        status: status.to_string(),
        plan_id: plan_id.map(str::to_string),
    })
}

impl Status {
    pub(crate) fn parse(value: &Value) -> Self {
        let o = value.as_object();
        let app = o.and_then(|o| o.get("app")).and_then(Value::as_object);
        Self {
            notifications: bool_field(o, "notifications"),
            auto_launch: bool_field(o, "autoLaunch"),
            auto_update: bool_field(o, "autoUpdate"),
            app_supported: bool_field(app, "supported"),
            app_installed: bool_field(app, "installed"),
            first_run: bool_field(o, "firstRun"),
            version: string_field(o, "version"),
            platform: string_field(o, "platform"),
            projects_dir: string_field(o, "projectsDir"),
            runtime: o
                .and_then(|o| o.get("runtimeMode"))
                .and_then(Value::as_object)
                .map(RuntimeStatus::parse),
            clients: o
                .and_then(|o| o.get("clients"))
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(parse_client).collect())
                .unwrap_or_default(),
            rea: o
                .and_then(|o| o.get("rea"))
                .and_then(Value::as_object)
                .map(parse_rea),
        }
    }
}

fn parse_rea(o: &Map<String, Value>) -> ReaStatus {
    let optional_string = |key: &str| {
        o.get(key)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let managed_by = match o.get("managedBy").and_then(Value::as_str) {
        Some("hub") => "hub",
        Some("user") => "user",
        _ => "none",
    }
    .to_owned();
    let (node_ok, node_message) = match o.get("node").and_then(Value::as_object) {
        Some(node) => (
            node.get("ok") != Some(&Value::Bool(false)),
            node.get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        ),
        None => (true, String::new()),
    };
    let pending_review = o
        .get("pendingReview")
        .and_then(Value::as_object)
        .map(|review| ReaPendingReview {
            version: review
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            reason: review
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        });
    let mut providers: Vec<ReaProvider> = o
        .get("providers")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let id = object
                        .get("id")
                        .or_else(|| object.get("name"))
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty())?;
                    Some(ReaProvider {
                        id: id.to_owned(),
                        available: object.get("available") != Some(&Value::Bool(false)),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    providers.sort_by(|left, right| {
        left.id
            .to_lowercase()
            .cmp(&right.id.to_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
    ReaStatus {
        enabled: o.get("enabled") == Some(&Value::Bool(true)),
        managed_by,
        active_version: optional_string("activeVersion"),
        previous_version: optional_string("previousVersion"),
        pinned_version: optional_string("pinnedVersion"),
        auto_update: o.get("autoUpdate") != Some(&Value::Bool(false)),
        node_ok,
        node_message,
        pending_activation: optional_string("pendingActivation"),
        pending_review,
        providers,
        last_error: optional_string("lastError"),
    }
}

impl RuntimeStatus {
    fn parse(o: &Map<String, Value>) -> Self {
        let window = o.get("window").and_then(Value::as_object);
        let search = o.get("search").and_then(Value::as_object);
        let env = o.get("env").and_then(Value::as_object);
        let rust = o.get("rust").and_then(Value::as_object);
        let requested = normalize_mode(&string_field(Some(o), "requested")).to_string();
        let window_name = if string_field(window, "effective") == "native" {
            "Rust native window"
        } else {
            "browser window"
        };
        let search_name = if string_field(search, "effective") == "native" {
            "Rust native search"
        } else {
            "JavaScript search"
        };
        let mut effective = format!("Effective state: {window_name} + {search_name}.");
        if bool_field(env, "nativeDisabled") {
            effective.push_str(" AGENT_HUB_NATIVE=0 forces the JavaScript variant.");
        } else if bool_field(env, "uiOverride") || bool_field(env, "searchOverride") {
            effective.push_str(
                " An explicit AGENT_HUB_NATIVE_SEARCH or AGENT_HUB_NATIVE_UI override wins for that component.",
            );
        } else if bool_field(window, "fallback") || bool_field(search, "fallback") {
            effective.push_str(" Missing Rust components fall back to JavaScript and the browser.");
        }
        let mut missing = Vec::new();
        let mut check = |label: &str, value: Option<&Value>, env_name: &str, file: &str| {
            let c = value.and_then(Value::as_object);
            if !bool_field(c, "available") {
                let reason = if bool_field(c, "override") {
                    format!("{env_name} path is not usable")
                } else if bool_field(c, "platformSupported") {
                    file.to_string()
                } else {
                    "platform not supported".to_string()
                };
                missing.push(format!("{label}: {reason}"));
            }
        };
        check(
            "native window",
            rust.and_then(|o| o.get("window")),
            "AGENT_HUB_NATIVE_UI",
            "native window file not installed",
        );
        check(
            "native search",
            rust.and_then(|o| o.get("search")),
            "AGENT_HUB_NATIVE_SEARCH",
            "native search addon not installed",
        );
        let unavailable = (!missing.is_empty()).then(|| {
            format!(
                "Rust components unavailable ({}). Rust requests fall back to the browser or JavaScript until the native files are installed.",
                missing.join("; ")
            )
        });
        Self {
            requested,
            effective,
            unavailable,
        }
    }
}

fn bool_field(object: Option<&Map<String, Value>>, key: &str) -> bool {
    object
        .and_then(|o| o.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn string_field(object: Option<&Map<String, Value>>, key: &str) -> String {
    object
        .and_then(|o| o.get(key))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn parse_client(value: &Value) -> Option<ClientInfo> {
    let o = value.as_object()?;
    let id = o.get("id")?.as_str()?;
    if id.is_empty() {
        return None;
    }
    let title = o
        .get("title")
        .and_then(Value::as_str)
        .filter(|title| !title.is_empty())
        .unwrap_or(id);
    Some(ClientInfo {
        id: id.to_string(),
        title: title.to_string(),
        installed: bool_field(Some(o), "installed"),
        can_install: bool_field(Some(o), "canInstall"),
        docs: string_field(Some(o), "docs"),
        sign_in: string_field(Some(o), "signIn"),
    })
}

fn parse_progress(body: &Value) -> Option<Progress> {
    let o = body.get("progress")?.as_object()?;
    let step = string_field(Some(o), "step");
    if step.is_empty() {
        return None;
    }
    Some(Progress {
        step,
        elapsed_ms: o
            .get("elapsedMs")
            .and_then(Value::as_f64)
            .filter(|ms| ms.is_finite() && *ms >= 0.0),
    })
}
