//! What the REA page knows: the parsed status, its form choices, the last identification and
//! the recent history. The browser has the same rules in `page/new-look/rea.js`.

use crate::shell::app::Loaded;
use serde_json::Value;

pub const DEFAULT_VERSION: &str = "7.2.0";
pub const REA_CLIENTS: [&str; 3] = ["dsh", "codex", "claude_code"];
const RECENT_LIMIT: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credit {
    pub name: String,
    pub author: String,
    pub copyright: String,
    pub license: String,
    pub repo_url: String,
    pub license_url: String,
    pub npm_package: String,
    pub npm_url: String,
}

impl Default for Credit {
    fn default() -> Self {
        Self {
            name: "Reverse Engineer Anything (REA)".to_owned(),
            author: "morluto and contributors".to_owned(),
            copyright: "Copyright (c) 2026 morluto".to_owned(),
            license: "MIT".to_owned(),
            repo_url: "https://github.com/morluto/rea".to_owned(),
            license_url: "https://github.com/morluto/rea/blob/main/LICENSE".to_owned(),
            npm_package: "rea-agents".to_owned(),
            npm_url: "https://www.npmjs.com/package/rea-agents".to_owned(),
        }
    }
}

impl Credit {
    pub fn parse(value: Option<&Value>) -> Self {
        let fallback = Self::default();
        let Some(object) = value.and_then(Value::as_object) else {
            return fallback;
        };
        let text = |key: &str, fallback: &str| {
            object
                .get(key)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .unwrap_or(fallback)
                .to_owned()
        };
        Self {
            name: text("name", &fallback.name),
            author: text("author", &fallback.author),
            copyright: text("copyright", &fallback.copyright),
            license: text("license", &fallback.license),
            repo_url: text("repoUrl", &fallback.repo_url),
            license_url: text("licenseUrl", &fallback.license_url),
            npm_package: text("npmPackage", &fallback.npm_package),
            npm_url: text("npmUrl", &fallback.npm_url),
        }
    }

    /// "Original creator: morluto and contributors · Copyright (c) 2026 morluto · MIT License"
    pub fn line(&self) -> String {
        format!(
            "Original creator: {} · {} · {} License",
            self.author, self.copyright, self.license
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NodeStatus {
    pub ok: bool,
    pub version: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registration {
    pub client: String,
    pub profile: String,
    pub skipped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderRow {
    pub id: String,
    pub available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingReview {
    pub version: String,
    pub reason: String,
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct HistoryEntry {
    pub at: Option<f64>,
    pub ok: bool,
    pub file_name: String,
    pub file_type: String,
    pub cached: bool,
    pub observation_count: Option<usize>,
    pub warning_count: Option<usize>,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Status {
    pub enabled: bool,
    pub managed_by: String,
    pub active_version: Option<String>,
    pub previous_version: Option<String>,
    pub pinned_version: Option<String>,
    pub auto_update: bool,
    pub node: Option<NodeStatus>,
    pub registrations: Vec<Registration>,
    pub providers: Vec<ProviderRow>,
    pub pending_review: Option<PendingReview>,
    pub pending_activation: Option<String>,
    pub last_error: Option<String>,
    pub recent_identify: Vec<HistoryEntry>,
    pub credit: Credit,
}

fn non_empty_string(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// Mirrors `itemText` in `rea.js`: strings stay, numbers and booleans become text and objects serialize.
pub fn item_text(item: &Value) -> String {
    match item {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => {
            if let Some(whole) = number.as_i64() {
                whole.to_string()
            } else if let Some(whole) = number.as_u64() {
                whole.to_string()
            } else if let Some(float) = number.as_f64() {
                if float.fract() == 0.0 && float.abs() < 1e21 {
                    format!("{float:.0}")
                } else {
                    float.to_string()
                }
            } else {
                number.to_string()
            }
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().map(item_text).collect())
        .unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentifyResult {
    pub file_type: String,
    pub file_path: String,
    pub input_hash: String,
    pub cached: bool,
    pub versions: Vec<(String, String)>,
    pub observations: Vec<String>,
    pub evidence: Vec<String>,
    pub warnings: Vec<String>,
    pub unresolved_questions: Vec<String>,
    pub json: String,
}

impl IdentifyResult {
    pub fn parse(value: &Value) -> Self {
        let file_type = non_empty_string(value, "fileType").unwrap_or_else(|| "unknown".to_owned());
        let file_path = non_empty_string(value, "filePath").unwrap_or_default();
        let input_hash = non_empty_string(value, "inputHash").unwrap_or_default();
        let cached = value.get("cached") == Some(&Value::Bool(true));
        let mut versions: Vec<(String, String)> = value
            .get("providerVersions")
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .filter_map(|(name, version)| {
                        let version = match version {
                            Value::String(text) => text.clone(),
                            other => item_text(other),
                        };
                        (!version.is_empty()).then(|| (name.clone(), version))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if !versions.iter().any(|(name, _)| name == "rea")
            && let Some(rea_version) = non_empty_string(value, "reaVersion")
        {
            versions.insert(0, ("rea".to_owned(), rea_version));
        }
        versions.sort_by(|left, right| {
            (left.0 != "rea", left.0.to_lowercase())
                .cmp(&(right.0 != "rea", right.0.to_lowercase()))
        });
        Self {
            file_type,
            file_path,
            input_hash,
            cached,
            versions,
            observations: string_list(value.get("observations")),
            evidence: string_list(value.get("evidence")),
            warnings: string_list(value.get("warnings")),
            unresolved_questions: string_list(value.get("unresolvedQuestions")),
            json: serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_owned()),
        }
    }

    pub fn versions_text(&self) -> String {
        if self.versions.is_empty() {
            "Unknown".to_owned()
        } else {
            self.versions
                .iter()
                .map(|(name, version)| format!("{name} {version}"))
                .collect::<Vec<_>>()
                .join(" · ")
        }
    }
}

impl Status {
    pub fn parse(value: &Value) -> Self {
        let managed_by = match value.get("managedBy").and_then(Value::as_str) {
            Some("hub") => "hub",
            Some("user") => "user",
            _ => "none",
        }
        .to_owned();
        let node = value
            .get("node")
            .and_then(Value::as_object)
            .map(|object| NodeStatus {
                ok: object.get("ok") != Some(&Value::Bool(false)),
                version: object
                    .get("version")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                message: object
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            });
        let registrations = value
            .get("registrations")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let client = item.get("client").and_then(Value::as_str)?;
                        if client.is_empty() {
                            return None;
                        }
                        Some(Registration {
                            client: client.to_owned(),
                            profile: item
                                .get("profile")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            skipped: item.get("skipped") == Some(&Value::Bool(true)),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let mut providers: Vec<ProviderRow> = value
            .get("providers")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let object = item.as_object()?;
                        let id = object
                            .get("id")
                            .or_else(|| object.get("name"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .unwrap_or("provider");
                        Some(ProviderRow {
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
        let pending_review = value
            .get("pendingReview")
            .and_then(Value::as_object)
            .map(|object| PendingReview {
                version: object
                    .get("version")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                reason: object
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                detail: object
                    .get("detail")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
            });
        let recent_identify = value
            .get("recentIdentify")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let object = item.as_object()?;
                        let file_name = object
                            .get("fileName")
                            .and_then(Value::as_str)
                            .filter(|name| !name.is_empty())
                            .unwrap_or("Unknown file")
                            .to_owned();
                        let at = object
                            .get("at")
                            .and_then(Value::as_f64)
                            .filter(|value| value.is_finite());
                        Some(HistoryEntry {
                            at,
                            ok: object.get("ok") != Some(&Value::Bool(false)),
                            file_name,
                            file_type: object
                                .get("fileType")
                                .and_then(Value::as_str)
                                .filter(|text| !text.is_empty())
                                .unwrap_or("unknown")
                                .to_owned(),
                            cached: object.get("cached") == Some(&Value::Bool(true)),
                            observation_count: object
                                .get("observationCount")
                                .and_then(Value::as_f64)
                                .filter(|value| value.is_finite() && *value >= 0.0)
                                .map(|value| value as usize),
                            warning_count: object
                                .get("warningCount")
                                .and_then(Value::as_f64)
                                .filter(|value| value.is_finite() && *value >= 0.0)
                                .map(|value| value as usize),
                            error: object
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self {
            enabled: value.get("enabled") == Some(&Value::Bool(true)),
            managed_by,
            active_version: non_empty_string(value, "activeVersion"),
            previous_version: non_empty_string(value, "previousVersion"),
            pinned_version: non_empty_string(value, "pinnedVersion"),
            auto_update: value.get("autoUpdate") != Some(&Value::Bool(false)),
            node,
            registrations,
            providers,
            pending_review,
            pending_activation: non_empty_string(value, "pendingActivation"),
            last_error: non_empty_string(value, "lastError"),
            recent_identify,
            credit: Credit::parse(value.get("credit")),
        }
    }

    pub fn installed(&self) -> bool {
        self.active_version.is_some()
    }

    pub fn managed_word(&self) -> &'static str {
        match self.managed_by.as_str() {
            "hub" => "Harness Hub",
            "user" => "User",
            _ => "None",
        }
    }

    pub fn auto_update_word(&self) -> &'static str {
        if self.pinned_version.is_some() {
            "Pinned"
        } else if !self.auto_update {
            "Off"
        } else {
            "Daily"
        }
    }

    pub fn node_word(&self) -> String {
        match &self.node {
            Some(node) if !node.message.is_empty() => node.message.clone(),
            Some(node) if !node.version.is_empty() => format!("Node.js {}", node.version),
            _ => "Unknown".to_owned(),
        }
    }

    pub fn pending_review_text(&self) -> String {
        let Some(review) = &self.pending_review else {
            return String::new();
        };
        if !review.detail.is_empty() {
            review.detail.clone()
        } else if !review.version.is_empty() {
            format!(
                "REA {} needs review before it can be installed.",
                review.version
            )
        } else {
            "A REA update needs review.".to_owned()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientRow {
    pub id: String,
    pub name: String,
    pub state: &'static str,
    pub status: &'static str,
    pub detail: String,
}

pub fn client_rows(status: Option<&Status>) -> Vec<ClientRow> {
    let registrations = status
        .map(|status| status.registrations.as_slice())
        .unwrap_or(&[]);
    REA_CLIENTS
        .iter()
        .map(|&id| {
            let found: Vec<&Registration> = registrations
                .iter()
                .filter(|entry| entry.client == id)
                .collect();
            let managed: Vec<&Registration> = found
                .iter()
                .copied()
                .filter(|entry| !entry.skipped)
                .collect();
            let skipped = found.iter().any(|entry| entry.skipped);
            let name = match id {
                "dsh" => "DeepSeek Harness (dsh)",
                "codex" => "Codex (codex)",
                "claude_code" => "Claude Code (claude_code)",
                other => other,
            };
            if !managed.is_empty() {
                let mut profiles: Vec<&str> = managed
                    .iter()
                    .map(|entry| entry.profile.as_str())
                    .filter(|profile| !profile.is_empty())
                    .collect();
                profiles.sort_unstable();
                profiles.dedup();
                ClientRow {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    state: "ok",
                    status: "Managed by Hub",
                    detail: if profiles.is_empty() {
                        String::new()
                    } else {
                        format!("Profile: {}", profiles.join(", "))
                    },
                }
            } else if skipped {
                ClientRow {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    state: "warn",
                    status: "User-managed",
                    detail: "Left alone by Harness Hub".to_owned(),
                }
            } else {
                ClientRow {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    state: "off",
                    status: "Not registered",
                    detail: String::new(),
                }
            }
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderLine {
    pub id: String,
    pub state: &'static str,
    pub status: &'static str,
}

pub fn provider_rows(status: Option<&Status>) -> Vec<ProviderLine> {
    status
        .map(|status| {
            status
                .providers
                .iter()
                .map(|provider| ProviderLine {
                    id: provider.id.clone(),
                    state: if provider.available { "ok" } else { "warn" },
                    status: if provider.available {
                        "Available"
                    } else {
                        "Optional · not installed"
                    },
                })
                .collect()
        })
        .unwrap_or_default()
}

/// "12:34:56" in UTC for a history row, or "" when the time is missing.
pub fn format_time(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|ms| ms.is_finite()) else {
        return String::new();
    };
    let secs = (ms / 1000.0).floor() as i64;
    let day = secs.rem_euclid(86_400);
    format!("{:02}:{:02}:{:02}", day / 3600, (day % 3600) / 60, day % 60)
}

/// Everything the REA page remembers from one frame to the next.
pub struct Rea {
    pub loaded: Loaded<Status>,
    pub busy: Option<String>,
    pub action_note: Option<String>,
    pub action_error: Option<String>,
    pub identify: Option<IdentifyResult>,
    pub identify_busy: bool,
    pub identify_error: Option<String>,
    pub version_input: String,
    pub version_edited: bool,
    pub pin: bool,
    pub auto_update: bool,
    pub remove_armed: bool,
    pub file_path: String,
    form_key: String,
}

impl Default for Rea {
    fn default() -> Self {
        Self {
            loaded: Loaded::default(),
            busy: None,
            action_note: None,
            action_error: None,
            identify: None,
            identify_busy: false,
            identify_error: None,
            version_input: DEFAULT_VERSION.to_owned(),
            version_edited: false,
            pin: false,
            auto_update: true,
            remove_armed: false,
            file_path: String::new(),
            form_key: String::new(),
        }
    }
}

impl Rea {
    pub fn start_status(&mut self) -> bool {
        if self.loaded.is_loading {
            return false;
        }
        self.loaded.is_loading = true;
        self.loaded.error = None;
        true
    }

    pub fn finish_status(&mut self, answer: Result<Value, String>) {
        self.loaded.is_loading = false;
        match answer {
            Ok(value) => {
                let status = Status::parse(&value);
                self.loaded.data = Some(status);
                self.loaded.error = None;
            }
            Err(message) => self.loaded.error = Some(message),
        }
        self.sync_form();
    }

    fn sync_form(&mut self) {
        let data = self.loaded.data.as_ref();
        let active = data.and_then(|status| status.active_version.clone());
        let pinned = data.and_then(|status| status.pinned_version.clone());
        let auto = data.map(|status| status.auto_update);
        let key = format!("{active:?}|{pinned:?}|{auto:?}");
        if key != self.form_key {
            self.form_key = key;
            self.version_edited = false;
            self.version_input = pinned
                .or(active)
                .unwrap_or_else(|| DEFAULT_VERSION.to_owned());
            self.pin = data
                .and_then(|status| status.pinned_version.as_ref())
                .is_some();
            self.auto_update = data.is_none_or(|status| status.auto_update);
        }
        if !self.version_edited && self.version_input.is_empty() {
            self.version_input = data
                .map(|status| {
                    status
                        .pinned_version
                        .clone()
                        .or_else(|| status.active_version.clone())
                        .unwrap_or_else(|| DEFAULT_VERSION.to_owned())
                })
                .unwrap_or_else(|| DEFAULT_VERSION.to_owned());
        }
    }

    pub fn start_action(&mut self, action: &str) -> bool {
        if self.busy.is_some() {
            return false;
        }
        self.busy = Some(action.to_owned());
        self.action_note = None;
        self.action_error = None;
        self.remove_armed = false;
        true
    }

    pub fn finish_action(&mut self, answer: Result<Value, String>) {
        let action = self.busy.take();
        match answer {
            Ok(value) => {
                let message = text_field(&value, "message");
                let error = text_field(&value, "error");
                if value.get("ok") == Some(&Value::Bool(false)) {
                    let text = error
                        .or(message)
                        .unwrap_or_else(|| "The REA action failed.".to_owned());
                    self.action_error = Some(with_review_reason(text, &value));
                } else {
                    let mut text = message.or(error);
                    if text.is_none() && value.get("skipped") == Some(&Value::Bool(true)) {
                        text = Some(match text_field(&value, "reason") {
                            Some(reason) => format!("REA skipped this action ({reason})."),
                            None => "REA skipped this action.".to_owned(),
                        });
                    }
                    let text =
                        text.unwrap_or_else(|| action_fallback(action.as_deref()).to_owned());
                    self.action_note = Some(with_review_reason(text, &value));
                }
            }
            Err(message) => self.action_error = Some(message),
        }
    }

    pub fn start_identify(&mut self) -> bool {
        if self.identify_busy {
            return false;
        }
        self.identify_busy = true;
        self.identify_error = None;
        true
    }

    pub fn finish_identify(&mut self, answer: Result<Value, String>) {
        self.identify_busy = false;
        match answer {
            Ok(value) => self.identify = Some(IdentifyResult::parse(&value)),
            Err(message) => self.identify_error = Some(message),
        }
    }

    /// The recent identifications, newest last, capped like the page's ring.
    pub fn history(&self) -> &[HistoryEntry] {
        let Some(status) = &self.loaded.data else {
            return &[];
        };
        &status.recent_identify[status.recent_identify.len().saturating_sub(RECENT_LIMIT)..]
    }
}

fn text_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn with_review_reason(text: String, value: &Value) -> String {
    let Some(review) = value.get("pendingReview").and_then(Value::as_object) else {
        return text;
    };
    let Some(reason) = review
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
    else {
        return text;
    };
    if text.to_lowercase().contains(&reason.to_lowercase()) {
        return text;
    }
    let suffix = review
        .get("detail")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|detail| !detail.is_empty())
        .map_or_else(|| format!("Review needed: {reason}."), str::to_owned);
    if text.is_empty() {
        suffix
    } else {
        format!("{text} {suffix}")
    }
}

fn action_fallback(action: Option<&str>) -> &'static str {
    match action {
        Some("check") => "REA update check finished.",
        Some("install") => "REA install finished.",
        Some("update") => "REA update finished.",
        Some("rollback") => "REA rollback finished.",
        Some("remove") => "REA removed.",
        Some("settings") => "REA settings saved.",
        _ => "The REA action finished.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn action_feedback_never_guesses_that_rea_is_up_to_date() {
        let mut rea = Rea::default();
        assert!(rea.start_action("remove"));
        rea.finish_action(Ok(json!({ "ok": true })));
        assert_eq!(rea.action_note.as_deref(), Some("REA removed."));
        assert_eq!(rea.action_error, None);

        assert!(rea.start_action("remove"));
        rea.finish_action(Ok(
            json!({ "ok": true, "message": "Removed REA and 1 registration." }),
        ));
        assert_eq!(
            rea.action_note.as_deref(),
            Some("Removed REA and 1 registration.")
        );

        assert!(rea.start_action("update"));
        rea.finish_action(Ok(json!({
            "ok": true,
            "skipped": true,
            "reason": "pinned",
        })));
        assert_eq!(
            rea.action_note.as_deref(),
            Some("REA skipped this action (pinned).")
        );

        assert!(rea.start_action("check"));
        rea.finish_action(Ok(json!({
            "ok": true,
            "message": "REA 8.0.0 is available.",
            "pendingReview": { "version": "8.0.0", "reason": "major" },
        })));
        assert_eq!(
            rea.action_note.as_deref(),
            Some("REA 8.0.0 is available. Review needed: major.")
        );

        assert!(rea.start_action("update"));
        rea.finish_action(Ok(json!({
            "ok": true,
            "message": "REA 8.0.0 needs review (major).",
            "pendingReview": { "version": "8.0.0", "reason": "major" },
        })));
        assert_eq!(
            rea.action_note.as_deref(),
            Some("REA 8.0.0 needs review (major)."),
            "the reason is not repeated"
        );

        assert!(rea.start_action("install"));
        rea.finish_action(Ok(json!({
            "ok": false,
            "error": "Install stopped.",
            "pendingReview": { "version": "8.0.0", "reason": "permissions" },
        })));
        assert_eq!(
            rea.action_error.as_deref(),
            Some("Install stopped. Review needed: permissions.")
        );

        assert!(rea.start_action("update"));
        rea.finish_action(Err("Could not reach Harness Hub.".to_owned()));
        assert_eq!(
            rea.action_error.as_deref(),
            Some("Could not reach Harness Hub.")
        );
    }

    #[test]
    fn check_action_uses_its_own_fallback() {
        let mut rea = Rea::default();
        assert!(rea.start_action("check"));
        rea.finish_action(Ok(json!({ "ok": true })));
        assert_eq!(
            rea.action_note.as_deref(),
            Some("REA update check finished.")
        );
    }
}
