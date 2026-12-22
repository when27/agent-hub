//! The 21 settings of `src/harness-hub/settings.js` and the checks of `normalizeRoleOverride`.

use serde::{Serialize, Serializer};
use serde_json::Value;

use crate::messages::ProcessSource;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OpenMode {
    Prompt,
    Helpers,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReopenMode {
    NewChat,
    Prompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ShowMode {
    Task,
    Active,
    All,
}

/// Which kinds of AI processes the canvas source tabs show. Always at least one kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CanvasSources {
    bits: u8,
}

/// Each choice with its setting id: `"all"` or the sources joined with `"+"` in mcp, foreign,
/// unknown order.
const CANVAS_SOURCE_IDS: [(u8, &str); 7] = [
    (0b111, "all"),
    (0b001, "mcp"),
    (0b010, "foreign"),
    (0b100, "unknown"),
    (0b011, "mcp+foreign"),
    (0b101, "mcp+unknown"),
    (0b110, "foreign+unknown"),
];

impl CanvasSources {
    pub const ALL: Self = Self { bits: 0b111 };

    pub fn from_id(value: &str) -> Option<Self> {
        CANVAS_SOURCE_IDS
            .iter()
            .find(|(_, id)| *id == value)
            .map(|&(bits, _)| Self { bits })
    }

    pub fn id(self) -> &'static str {
        CANVAS_SOURCE_IDS
            .iter()
            .find(|(bits, _)| *bits == self.bits)
            .map_or("all", |&(_, id)| id)
    }

    pub fn contains(self, source: ProcessSource) -> bool {
        self.bits & source_bit(source) != 0
    }

    pub fn is_all(self) -> bool {
        self.bits == Self::ALL.bits
    }

    /// `nextCanvasSources`. `source` is `None` for the All tab.
    pub fn next(self, source: Option<ProcessSource>, add: bool) -> Self {
        let Some(source) = source else {
            return Self::ALL;
        };
        let bit = source_bit(source);
        let only_this = self.bits == bit;
        let bits = match (add, only_this) {
            // A plain click on the only chosen tab goes back to All.
            (false, true) => Self::ALL.bits,
            (false, false) => bit,
            // The last chosen tab stays chosen.
            (true, true) => bit,
            (true, false) => self.bits ^ bit,
        };
        Self { bits }
    }
}

impl Default for CanvasSources {
    fn default() -> Self {
        Self::ALL
    }
}

impl Serialize for CanvasSources {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(self.id())
    }
}

fn source_bit(source: ProcessSource) -> u8 {
    match source {
        ProcessSource::Mcp => 0b001,
        ProcessSource::Foreign => 0b010,
        ProcessSource::Unknown => 0b100,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PresetId {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Desktop,
    Headless,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RoleOverride {
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alibaba: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Profile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Why a role override was refused. The page only needs to know that it was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidOverride;

const ROLE_TEXT_MAX: usize = 120;
const ROLE_OVERRIDE_KEYS: [&str; 7] = [
    "agent", "model", "effort", "alibaba", "provider", "profile", "label",
];

impl RoleOverride {
    /// `normalizeRoleOverride`: `Ok(None)` is JSON `null`, which means "use the preset's default".
    pub fn from_value(value: &Value) -> Result<Option<Self>, InvalidOverride> {
        if value.is_null() {
            return Ok(None);
        }
        let Value::Object(record) = value else {
            return Err(InvalidOverride);
        };
        if record
            .keys()
            .any(|key| !ROLE_OVERRIDE_KEYS.contains(&key.as_str()))
        {
            return Err(InvalidOverride);
        }

        let agent = match record.get("agent") {
            Some(Value::String(agent)) if is_role_agent(agent) => agent.clone(),
            _ => return Err(InvalidOverride),
        };
        let model = match record.get("model") {
            None => None,
            Some(Value::String(model)) if is_safe_role_text(model) && !has_js_whitespace(model) => {
                Some(model.clone())
            }
            Some(_) => return Err(InvalidOverride),
        };
        let effort = match record.get("effort") {
            None => None,
            Some(Value::String(effort)) if is_role_effort(effort) => Some(effort.clone()),
            Some(_) => return Err(InvalidOverride),
        };
        let alibaba = match record.get("alibaba") {
            None => None,
            Some(Value::Bool(alibaba)) => Some(*alibaba),
            Some(_) => return Err(InvalidOverride),
        };
        let provider = match record.get("provider") {
            None => None,
            Some(Value::String(provider)) if is_role_provider(provider) => Some(provider.clone()),
            Some(_) => return Err(InvalidOverride),
        };
        let profile = match record.get("profile") {
            None => None,
            Some(Value::String(profile)) if profile == "desktop" => Some(Profile::Desktop),
            Some(Value::String(profile)) if profile == "headless" => Some(Profile::Headless),
            Some(_) => return Err(InvalidOverride),
        };
        let label = match record.get("label") {
            None => None,
            Some(Value::String(raw)) => {
                if utf16_len(raw) > ROLE_TEXT_MAX || raw.chars().any(is_role_control) {
                    return Err(InvalidOverride);
                }
                let trimmed = trim_js(raw);
                if trimmed.is_empty() {
                    return Err(InvalidOverride);
                }
                Some(trimmed.to_owned())
            }
            Some(_) => return Err(InvalidOverride),
        };

        // Any explicit alibaba flag (true or false) cannot be mixed with a saved/dynamic selector.
        if alibaba.is_some() && (provider.is_some() || model.is_some() || profile.is_some()) {
            return Err(InvalidOverride);
        }
        if provider.is_some() && model.is_none() {
            return Err(InvalidOverride);
        }
        if profile.is_some() && (provider.is_none() || model.is_none()) {
            return Err(InvalidOverride);
        }

        Ok(Some(Self {
            agent,
            model,
            effort,
            alibaba,
            provider,
            profile,
            label,
        }))
    }

    /// `formatRoleOverrideLabel` for a valid override, e.g. "gpt-6.3-astra (high)".
    pub fn display_label(&self) -> String {
        let mut base = self.label.clone().unwrap_or_default();
        if base.is_empty() {
            if self.alibaba == Some(true) {
                base = if self.agent.is_empty() {
                    "alibaba".to_owned()
                } else {
                    self.agent.clone()
                };
            } else if let (Some(provider), Some(model)) =
                (non_empty(&self.provider), non_empty(&self.model))
            {
                base = format!("{provider}/{model}");
            } else {
                base = non_empty(&self.model)
                    .or_else(|| (!self.agent.is_empty()).then_some(self.agent.as_str()))
                    .or_else(|| non_empty(&self.provider))
                    .unwrap_or("Custom override")
                    .to_owned();
            }
        }
        let mut details: Vec<String> = Vec::new();
        if self.alibaba == Some(true) && !base.to_ascii_lowercase().contains("alibaba") {
            details.push("alibaba".to_owned());
        }
        if let Some(effort) = non_empty(&self.effort) {
            details.push(effort.to_owned());
        }
        if details.is_empty() {
            base
        } else {
            format!("{base} ({})", details.join(", "))
        }
    }
}

/// The twelve role override settings, in the order of `ROLE_OVERRIDE_SETTINGS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RoleKey {
    Worker,
    Reader,
    Auditor,
    Architect,
    Orchestrator,
    Compiler,
    BillboardGlm,
    BillboardQwen,
    BillboardOpus,
    BillboardNeon,
    TestWriter,
    Debloater,
}

impl RoleKey {
    pub const ALL: [RoleKey; 12] = [
        Self::Worker,
        Self::Reader,
        Self::Auditor,
        Self::Architect,
        Self::Orchestrator,
        Self::Compiler,
        Self::BillboardGlm,
        Self::BillboardQwen,
        Self::BillboardOpus,
        Self::BillboardNeon,
        Self::TestWriter,
        Self::Debloater,
    ];

    /// The name in the settings JSON, e.g. "presetWorker".
    pub fn setting_name(self) -> &'static str {
        match self {
            Self::Worker => "presetWorker",
            Self::Reader => "presetReader",
            Self::Auditor => "presetAuditor",
            Self::Architect => "presetArchitect",
            Self::Orchestrator => "presetOrchestrator",
            Self::Compiler => "presetCompiler",
            Self::BillboardGlm => "presetBillboardGlm",
            Self::BillboardQwen => "presetBillboardQwen",
            Self::BillboardOpus => "presetBillboardOpus",
            Self::BillboardNeon => "presetBillboardNeon",
            Self::TestWriter => "presetTestWriter",
            Self::Debloater => "presetDebloater",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSettings {
    pub open: OpenMode,
    pub reopen: ReopenMode,
    pub theme: Theme,
    pub show: ShowMode,
    pub canvas_sources: CanvasSources,
    pub close_with_harnesses: bool,
    pub always_on_top: bool,
    pub minimap: bool,
    pub preset: Option<PresetId>,
    pub preset_worker: Option<RoleOverride>,
    pub preset_reader: Option<RoleOverride>,
    pub preset_auditor: Option<RoleOverride>,
    pub preset_architect: Option<RoleOverride>,
    pub preset_orchestrator: Option<RoleOverride>,
    pub preset_compiler: Option<RoleOverride>,
    pub preset_billboard_glm: Option<RoleOverride>,
    pub preset_billboard_qwen: Option<RoleOverride>,
    pub preset_billboard_opus: Option<RoleOverride>,
    pub preset_billboard_neon: Option<RoleOverride>,
    pub preset_test_writer: Option<RoleOverride>,
    pub preset_debloater: Option<RoleOverride>,
}

impl Default for HubSettings {
    fn default() -> Self {
        Self {
            open: OpenMode::Prompt,
            reopen: ReopenMode::NewChat,
            theme: Theme::System,
            show: ShowMode::Task,
            canvas_sources: CanvasSources::ALL,
            close_with_harnesses: true,
            always_on_top: false,
            minimap: true,
            preset: None,
            preset_worker: None,
            preset_reader: None,
            preset_auditor: None,
            preset_architect: None,
            preset_orchestrator: None,
            preset_compiler: None,
            preset_billboard_glm: None,
            preset_billboard_qwen: None,
            preset_billboard_opus: None,
            preset_billboard_neon: None,
            preset_test_writer: None,
            preset_debloater: None,
        }
    }
}

impl HubSettings {
    /// `mergeSettings`: take every known key with a valid value, skip the rest. Returns whether anything changed.
    pub fn merge(&mut self, incoming: &Value) -> bool {
        let Value::Object(incoming) = incoming else {
            return false;
        };
        let mut changed = false;

        if let Some(value) = incoming.get("open")
            && let Some(next) = parse_open_mode(value)
            && self.open != next
        {
            self.open = next;
            changed = true;
        }
        if let Some(value) = incoming.get("reopen")
            && let Some(next) = parse_reopen_mode(value)
            && self.reopen != next
        {
            self.reopen = next;
            changed = true;
        }
        if let Some(value) = incoming.get("theme")
            && let Some(next) = parse_theme(value)
            && self.theme != next
        {
            self.theme = next;
            changed = true;
        }
        if let Some(value) = incoming.get("show")
            && let Some(next) = parse_show_mode(value)
            && self.show != next
        {
            self.show = next;
            changed = true;
        }
        if let Some(value) = incoming.get("canvasSources")
            && let Some(next) = value.as_str().and_then(CanvasSources::from_id)
            && self.canvas_sources != next
        {
            self.canvas_sources = next;
            changed = true;
        }
        if let Some(value) = incoming.get("closeWithHarnesses")
            && let Some(next) = value.as_bool()
            && self.close_with_harnesses != next
        {
            self.close_with_harnesses = next;
            changed = true;
        }
        if let Some(value) = incoming.get("alwaysOnTop")
            && let Some(next) = value.as_bool()
            && self.always_on_top != next
        {
            self.always_on_top = next;
            changed = true;
        }
        if let Some(value) = incoming.get("minimap")
            && let Some(next) = value.as_bool()
            && self.minimap != next
        {
            self.minimap = next;
            changed = true;
        }
        if let Some(value) = incoming.get("preset") {
            let next = match value {
                Value::Null => Some(None),
                Value::String(text) => match text.as_str() {
                    "low" => Some(Some(PresetId::Low)),
                    "medium" => Some(Some(PresetId::Medium)),
                    "high" => Some(Some(PresetId::High)),
                    _ => None,
                },
                _ => None,
            };
            if let Some(next) = next
                && self.preset != next
            {
                self.preset = next;
                changed = true;
            }
        }

        if let Some(value) = incoming.get("presetWorker") {
            merge_role_override(&mut self.preset_worker, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetReader") {
            merge_role_override(&mut self.preset_reader, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetAuditor") {
            merge_role_override(&mut self.preset_auditor, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetArchitect") {
            merge_role_override(&mut self.preset_architect, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetOrchestrator") {
            merge_role_override(&mut self.preset_orchestrator, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetCompiler") {
            merge_role_override(&mut self.preset_compiler, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetBillboardGlm") {
            merge_role_override(&mut self.preset_billboard_glm, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetBillboardQwen") {
            merge_role_override(&mut self.preset_billboard_qwen, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetBillboardOpus") {
            merge_role_override(&mut self.preset_billboard_opus, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetBillboardNeon") {
            merge_role_override(&mut self.preset_billboard_neon, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetTestWriter") {
            merge_role_override(&mut self.preset_test_writer, value, &mut changed);
        }
        if let Some(value) = incoming.get("presetDebloater") {
            merge_role_override(&mut self.preset_debloater, value, &mut changed);
        }

        changed
    }

    pub fn role(&self, key: RoleKey) -> Option<&RoleOverride> {
        match key {
            RoleKey::Worker => self.preset_worker.as_ref(),
            RoleKey::Reader => self.preset_reader.as_ref(),
            RoleKey::Auditor => self.preset_auditor.as_ref(),
            RoleKey::Architect => self.preset_architect.as_ref(),
            RoleKey::Orchestrator => self.preset_orchestrator.as_ref(),
            RoleKey::Compiler => self.preset_compiler.as_ref(),
            RoleKey::BillboardGlm => self.preset_billboard_glm.as_ref(),
            RoleKey::BillboardQwen => self.preset_billboard_qwen.as_ref(),
            RoleKey::BillboardOpus => self.preset_billboard_opus.as_ref(),
            RoleKey::BillboardNeon => self.preset_billboard_neon.as_ref(),
            RoleKey::TestWriter => self.preset_test_writer.as_ref(),
            RoleKey::Debloater => self.preset_debloater.as_ref(),
        }
    }
}

fn merge_role_override(field: &mut Option<RoleOverride>, value: &Value, changed: &mut bool) {
    let Ok(next) = RoleOverride::from_value(value) else {
        return;
    };
    if *field != next {
        *field = next;
        *changed = true;
    }
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|text| !text.is_empty())
}

fn parse_open_mode(value: &Value) -> Option<OpenMode> {
    match value.as_str()? {
        "prompt" => Some(OpenMode::Prompt),
        "helpers" => Some(OpenMode::Helpers),
        "never" => Some(OpenMode::Never),
        _ => None,
    }
}

fn parse_reopen_mode(value: &Value) -> Option<ReopenMode> {
    match value.as_str()? {
        "new-chat" => Some(ReopenMode::NewChat),
        "prompt" => Some(ReopenMode::Prompt),
        _ => None,
    }
}

fn parse_theme(value: &Value) -> Option<Theme> {
    match value.as_str()? {
        "system" => Some(Theme::System),
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}

fn parse_show_mode(value: &Value) -> Option<ShowMode> {
    match value.as_str()? {
        "task" => Some(ShowMode::Task),
        "active" => Some(ShowMode::Active),
        "all" => Some(ShowMode::All),
        _ => None,
    }
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn is_role_agent(agent: &str) -> bool {
    let bytes = agent.as_bytes();
    if bytes.len() > 32 {
        return false;
    }
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    first.is_ascii_lowercase()
        && rest.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(*byte, b'_' | b'-')
        })
}

fn is_role_effort(effort: &str) -> bool {
    let bytes = effort.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-'))
}

fn is_role_provider(provider: &str) -> bool {
    let bytes = provider.as_bytes();
    if bytes.len() > 64 {
        return false;
    }
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && rest
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b'-'))
}

fn is_safe_role_text(text: &str) -> bool {
    let length = utf16_len(text);
    length > 0 && length <= ROLE_TEXT_MAX && !text.chars().any(is_role_control)
}

fn has_js_whitespace(text: &str) -> bool {
    text.chars().any(is_js_whitespace)
}

/// `ROLE_CONTROL_PATTERN`: C0 and C1 controls plus the two Unicode line separators.
pub(crate) fn is_role_control(character: char) -> bool {
    matches!(
        character,
        '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}' | '\u{2028}' | '\u{2029}'
    )
}

/// JavaScript `\s` and `String.prototype.trim`: Unicode space separators and line terminators.
pub(crate) fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000a}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub(crate) fn trim_js(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}
