// The last step of every preset: it runs after the auditor (in High after the final judge).
const DEBLOATER_ROW = {
  stage: "Debloater",
  model: "DeepSeek Alibaba",
  setting: "low effort, read-only",
  responsibility: "After the audit fixes, finds dead code, duplication and slow paths; behavior stays the same",
};

const ROSTER_LOW = [
  {
    stage: "Architect (Planner)",
    model: "User-facing AI agent (active harness)",
    setting: "plan",
    responsibility: "Clarifies scope and defines scoped tasks",
  },
  {
    stage: "Implementation",
    model: "DeepSeek Alibaba (up to 2 workers as needed, high effort)",
    setting: "Alibaba route",
    responsibility: "Implements assigned non-overlapping folders; uses only as many workers as useful independent assignments",
  },
  {
    stage: "Reader",
    model: "Gemini / Helium",
    setting: "read-only review",
    responsibility: "Gathers context and points out risks",
  },
  {
    stage: "Auditor",
    model: "GPT-6.3 Astra",
    setting: "high effort",
    responsibility: "Audits implementation and findings",
  },
  DEBLOATER_ROW,
];

const ROSTER_MEDIUM = [
  {
    stage: "Architect (Planner)",
    model: "User-facing AI agent (active harness)",
    setting: "plan",
    responsibility: "Clarifies scope and defines scoped tasks",
  },
  {
    stage: "Implementation",
    model: "DeepSeek Alibaba (up to 6 workers as needed, high effort)",
    setting: "Alibaba route",
    responsibility: "Implements parallel tasks in assigned non-overlapping folders; uses only as many workers as useful independent assignments",
  },
  {
    stage: "Reader",
    model: "Gemini / Helium",
    setting: "read-only review",
    responsibility: "Gathers context and points out risks",
  },
  {
    stage: "Auditor",
    model: "GPT-6.3 Astra",
    setting: "high effort",
    responsibility: "Audits implementation and findings",
  },
  DEBLOATER_ROW,
];

const ROSTER_HIGH = [
  {
    stage: "Orchestrator",
    model: "Claude",
    setting: "normal (ultracode off)",
    responsibility: "Interfaces with custom MCP server; manages state, lock lifecycles, and stage transitions",
  },
  {
    stage: "Architect (Planner)",
    model: "GPT-6.3 Astra (temporary) -> Opus (xhigh)",
    setting: "temporary GPT-6.3 Astra, xhigh transition",
    responsibility: "Breaks requests into scoped tasks and assigns non-overlapping folder ownership",
  },
  {
    stage: "Implementation",
    model: "DeepSeek Alibaba (up to 6 workers as needed, high effort)",
    setting: "Alibaba route",
    responsibility: "Parallel feature implementation inside locked directories with structured report.md outputs; uses only as many workers as useful independent assignments",
  },
  {
    stage: "Compiler / Gate",
    model: "Gemini Helium (high)",
    setting: "high effort",
    responsibility: "Runs once per batch to verify worker reports against real combined.diff and test output before review",
  },
  {
    stage: "Blind Billboard",
    model: "GLM-5.4, Qwen4-Max, Opus (xhigh), Neon (high)",
    setting: "4-family blind notes after compiled_brief.md and combined.diff",
    responsibility: "Submits evidence-gated findings without seeing other slots",
  },
  {
    stage: "Final Judge",
    model: "Opus (xhigh)",
    setting: "xhigh effort",
    responsibility: "Unlocks billboard, reconciles notes against own verdict, approves patches, clears final push",
  },
  DEBLOATER_ROW,
];

export function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

const ROLE_OVERRIDE_KEYS = Object.freeze(["agent", "model", "effort", "alibaba", "provider", "profile", "label"]);
export const PRESET_ROLE_SETTING_MAP = Object.freeze({
  worker: "presetWorker",
  reader: "presetReader",
  auditor: "presetAuditor",
  orchestrator: "presetOrchestrator",
  architect: "presetArchitect",
  compiler: "presetCompiler",
  billboardGlm: "presetBillboardGlm",
  billboardQwen: "presetBillboardQwen",
  billboardOpus: "presetBillboardOpus",
  billboardNeon: "presetBillboardNeon",
  testWriter: "presetTestWriter",
  debloater: "presetDebloater",
});
export const PRESET_OVERRIDE_SETTING_KEYS = Object.freeze(Object.values(PRESET_ROLE_SETTING_MAP));
export const PRESET_ROLE_KEYS = Object.freeze(Object.keys(PRESET_ROLE_SETTING_MAP));
const BILLBOARD_OVERRIDE_SLOTS = Object.freeze({
  billboardGlm: "glm",
  billboardQwen: "qwen",
  billboardOpus: "opus",
  billboardNeon: "neon",
});
const AGENT_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const EFFORT_PATTERN = /^[a-z0-9_-]{1,32}$/i;
const MODEL_BAD_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LABEL_BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkRoleOverride(value, fieldName) {
  if (value === null || value === undefined) return undefined;
  if (!isPlainObject(value)) return `${fieldName} must be null or a plain object.`;
  const unknown = Object.keys(value).find((key) => !ROLE_OVERRIDE_KEYS.includes(key));
  if (unknown !== undefined) {
    return `${fieldName} has unknown key ${JSON.stringify(unknown)}. Allowed keys: ${ROLE_OVERRIDE_KEYS.join(", ")}.`;
  }
  if (typeof value.agent !== "string" || !AGENT_ID_PATTERN.test(value.agent)) {
    return `${fieldName}.agent must be an agent id like "codex" (lowercase letters, digits, "-" or "_", up to 32 chars).`;
  }
  if (value.alibaba !== undefined && typeof value.alibaba !== "boolean") {
    return `${fieldName}.alibaba must be true or false.`;
  }
  const hasProvider = value.provider !== undefined;
  const hasModel = value.model !== undefined;
  const hasProfile = value.profile !== undefined;
  if (value.alibaba !== undefined && (hasProvider || hasModel || hasProfile)) {
    return `${fieldName}.alibaba cannot be combined with provider, model or profile.`;
  }
  if (hasProvider) {
    if (typeof value.provider !== "string" || !PROVIDER_ID_PATTERN.test(value.provider)) {
      return `${fieldName}.provider must be a provider id like "alibaba-deepseek" (letters, digits, ".", "-" or "_", up to 64 chars).`;
    }
    if (!hasModel) return `${fieldName}.provider requires model.`;
  }
  if (hasProfile) {
    if (value.profile !== "desktop" && value.profile !== "headless") {
      return `${fieldName}.profile must be "desktop" or "headless".`;
    }
    if (!hasProvider || !hasModel) return `${fieldName}.profile requires provider and model.`;
  }
  if (hasModel) {
    if (typeof value.model !== "string" || !value.model.length || value.model.length > 120 || MODEL_BAD_CHARS.test(value.model)) {
      return `${fieldName}.model must be a non-empty model id up to 120 chars without spaces or control characters.`;
    }
  }
  if (value.effort !== undefined) {
    if (typeof value.effort !== "string" || !EFFORT_PATTERN.test(value.effort)) {
      return `${fieldName}.effort must be 1-32 letters, digits, "-" or "_".`;
    }
  }
  if (value.label !== undefined) {
    if (typeof value.label !== "string" || !value.label.trim() || value.label.length > 120 || LABEL_BAD_CHARS.test(value.label)) {
      return `${fieldName}.label must be a non-empty string up to 120 chars without control characters.`;
    }
  }
  return undefined;
}

/** Why a worker/auditor role override is invalid, or undefined when it is valid. Never throws. */
export function roleOverrideError(value, fieldName = "override") {
  try {
    return checkRoleOverride(value, fieldName);
  } catch {
    return `${fieldName} could not be read.`;
  }
}

/** Null for "use the preset default", a clean role override object, or undefined when invalid. */
export function normalizeRoleOverride(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    return lowered === "" || lowered === "default" || lowered === "none" ? null : undefined;
  }
  if (roleOverrideError(value) !== undefined) return undefined;
  const normalized = { agent: value.agent };
  if (value.model !== undefined) normalized.model = value.model;
  if (value.effort !== undefined) normalized.effort = value.effort;
  if (value.alibaba !== undefined) normalized.alibaba = value.alibaba;
  if (value.provider !== undefined) normalized.provider = value.provider;
  if (value.profile !== undefined) normalized.profile = value.profile;
  if (value.label !== undefined) normalized.label = value.label.trim();
  return normalized;
}

/** Null for each role without a valid override, normalized override objects otherwise. Never throws. */
export function presetOverridesFromSettings(settings) {
  const overrides = {};
  for (const [role, settingKey] of Object.entries(PRESET_ROLE_SETTING_MAP)) {
    try {
      overrides[role] = normalizeRoleOverride(settings?.[settingKey]) ?? null;
    } catch {
      overrides[role] = null;
    }
  }
  return overrides;
}

/** Concise human-readable role label, e.g. "codex / gpt-6.3-astra (high)". */
export function formatRoleOverride(override) {
  const normalized = normalizeRoleOverride(override);
  if (!normalized) return undefined;
  if (normalized.label) {
    if (normalized.effort && !new RegExp(`\\b${normalized.effort}\\b`, "i").test(normalized.label)) {
      return `${normalized.label} (${normalized.effort})`;
    }
    return normalized.label;
  }
  if (normalized.alibaba) {
    return `${normalized.agent} (alibaba${normalized.effort ? `, ${normalized.effort}` : ""})`;
  }
  if (normalized.provider && normalized.model) {
    const tags = [normalized.profile, normalized.effort].filter(Boolean);
    return `${normalized.agent} [${normalized.provider}/${normalized.model}]${tags.length ? ` (${tags.join(", ")})` : ""}`;
  }
  const effortSuffix = normalized.effort ? ` (${normalized.effort})` : "";
  if (normalized.model) return `${normalized.agent} / ${normalized.model}${effortSuffix}`;
  return `${normalized.agent}${effortSuffix}`;
}

function roleOverrideFields(override) {
  const fields = {};
  for (const key of ROLE_OVERRIDE_KEYS) {
    if (override[key] !== undefined) fields[key] = override[key];
  }
  return fields;
}

function roleRowLabel(override) {
  if (override.label) return override.label;
  if (override.provider && override.model) return `${override.agent} [${override.provider}/${override.model}]`;
  if (override.model) return `${override.agent} / ${override.model}`;
  return override.agent;
}

function roleRouteParts(override) {
  if (override.alibaba) return ["Alibaba route"];
  if (override.provider) return [`Saved DSH route${override.profile ? ` (${override.profile})` : ""}`];
  return [];
}

function applyWorkerOverride(preset, override) {
  const count = preset.workers ?? preset.implementation?.count ?? 1;
  preset.implementation = applyRoleFieldsOverride(preset.implementation, override);
  const row = Array.isArray(preset.roster) ? preset.roster.find((item) => item.stage === "Implementation") : undefined;
  if (!row) return;
  const routeParts = roleRouteParts(override);
  if (!routeParts.length) routeParts.push(override.agent === "deepseek" ? "Native route" : "Custom route");
  row.model = `${roleRowLabel(override)} (up to ${count} worker${count === 1 ? "" : "s"} as needed${override.effort ? `, ${override.effort} effort` : ""})`;
  row.setting = routeParts.join(", ");
}

function roleRowSetting(override) {
  const parts = roleRouteParts(override);
  if (override.effort) parts.push(`${override.effort} effort`);
  return parts.length ? parts.join(", ") : "Custom override";
}

function applyRoleFieldsOverride(target, override) {
  const updated = { ...target };
  for (const key of ROLE_OVERRIDE_KEYS) delete updated[key];
  Object.assign(updated, roleOverrideFields(override), { override: true });
  updated.label ??= formatRoleOverride(override);
  return updated;
}

function updateRoleRosterRow(preset, stage, override) {
  const row = Array.isArray(preset.roster) ? preset.roster.find((item) => item.stage === stage) : undefined;
  if (!row) return;
  row.model = roleRowLabel(override);
  row.setting = roleRowSetting(override);
}

function applyRoleOverride(preset, field, stage, override) {
  if (!preset[field] || typeof preset[field] !== "object") return;
  preset[field] = applyRoleFieldsOverride(preset[field], override);
  updateRoleRosterRow(preset, stage, override);
}

function applyBillboardOverride(preset, role, override) {
  if (!Array.isArray(preset.billboard)) return false;
  const slotKey = BILLBOARD_OVERRIDE_SLOTS[role];
  const index = preset.billboard.findIndex((slot) => slot?.slot === slotKey);
  if (index === -1) return false;
  const slot = { ...preset.billboard[index] };
  for (const key of ROLE_OVERRIDE_KEYS) delete slot[key];
  Object.assign(slot, roleOverrideFields(override), { override: true, label: formatRoleOverride(override) });
  preset.billboard[index] = slot;
  return true;
}

function applySpecialistOverride(preset, roleKey, override) {
  const target = preset[roleKey];
  if (!target || typeof target !== "object") return;
  const updated = applyRoleFieldsOverride(target, override);
  updated.role = roleKey === "testWriter" ? "test-writer" : "debloater";
  updated.readOnly = roleKey === "debloater";
  preset[roleKey] = updated;
  if (roleKey === "debloater") updateRoleRosterRow(preset, "Debloater", override);
}

/** Apply valid role overrides to a copy of a built-in preset. */
export function resolvePreset(id, overrides = {}) {
  const preset = getPreset(id);
  if (!preset) return null;
  const resolved = structuredClone(preset);
  const safeOverrides = overrides && typeof overrides === "object" && !Array.isArray(overrides) ? overrides : {};
  const normalized = {};
  for (const role of PRESET_ROLE_KEYS) normalized[role] = normalizeRoleOverride(safeOverrides[role]);
  if (normalized.worker) {
    applyWorkerOverride(resolved, normalized.worker);
    if (!normalized.testWriter) applySpecialistOverride(resolved, "testWriter", normalized.worker);
  }
  if (normalized.testWriter) applySpecialistOverride(resolved, "testWriter", normalized.testWriter);
  if (normalized.debloater) applySpecialistOverride(resolved, "debloater", normalized.debloater);
  const judged = resolved.id === "high" ? ["finalJudge", "Final Judge"] : ["auditor", "Auditor"];
  for (const [role, field, stage] of [
    ["reader", "reader", "Reader"],
    ["auditor", ...judged],
    ["orchestrator", "orchestrator", "Orchestrator"],
    ["architect", "architect", "Architect (Planner)"],
    ["compiler", "compiler", "Compiler / Gate"],
  ]) {
    if (normalized[role]) applyRoleOverride(resolved, field, stage, normalized[role]);
  }
  let billboardChanged = false;
  for (const role of Object.keys(BILLBOARD_OVERRIDE_SLOTS)) {
    const override = normalized[role];
    if (override && applyBillboardOverride(resolved, role, override)) billboardChanged = true;
  }
  if (billboardChanged) {
    const row = Array.isArray(resolved.roster) ? resolved.roster.find((item) => item.stage === "Blind Billboard") : undefined;
    if (row) row.model = resolved.billboard.map((slot) => slot.label).join(", ");
  }
  return resolved;
}

export const PRESET_IDS = Object.freeze(["low", "medium", "high"]);

function specialistDefaults() {
  return {
    testWriter: {
      role: "test-writer",
      agent: "deepseek",
      alibaba: true,
      effort: "high",
      readOnly: false,
      label: "DeepSeek Alibaba · high",
    },
    debloater: {
      role: "debloater",
      agent: "deepseek",
      alibaba: true,
      effort: "low",
      readOnly: true,
      label: "DeepSeek Alibaba · low (read-only)",
    },
  };
}

/** Worker capacity of a built-in or resolved preset. */
export function presetWorkerLimit(preset) {
  const raw = preset?.workerLimit ?? preset?.workers ?? preset?.implementation?.count;
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

export const PRESETS = deepFreeze({
  low: {
    id: "low",
    label: "Low",
    summary: "1 Architect, up to 2 DeepSeek workers as needed (Alibaba, high effort), 1 reader (Gemini/Helium), 1 auditor (GPT-6.3 Astra), then a read-only debloater, optional test-writer specialist",
    workers: 2,
    workerLimit: 2,
    architect: { role: "architect", label: "User-facing AI agent (active harness)" },
    implementation: { count: 2, agent: "deepseek", alibaba: true, effort: "high" },
    reader: { count: 1, label: "Gemini / Helium", agents: ["gemini", "antigravity"] },
    auditor: { count: 1, agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" },
    ...specialistDefaults(),
    panelMode: "standard",
    maxPatchCycles: 0,
    roster: ROSTER_LOW,
  },
  medium: {
    id: "medium",
    label: "Medium",
    summary: "1 Architect, up to 6 DeepSeek workers as needed (Alibaba, high effort), 1 reader (Gemini/Helium), 1 auditor (GPT-6.3 Astra), then a read-only debloater, optional test-writer specialist",
    workers: 6,
    workerLimit: 6,
    architect: { role: "architect", label: "User-facing AI agent (active harness)" },
    implementation: { count: 6, agent: "deepseek", alibaba: true, effort: "high" },
    reader: { count: 1, label: "Gemini / Helium", agents: ["gemini", "antigravity"] },
    auditor: { count: 1, agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" },
    ...specialistDefaults(),
    panelMode: "standard",
    maxPatchCycles: 0,
    roster: ROSTER_MEDIUM,
  },
  high: {
    id: "high",
    label: "High",
    summary: "Single-branch multi-model DevOps pipeline with up to 6 DeepSeek workers as needed, Helium diff gate, 4-family blind billboard, Opus Final Judge, a debloat step before push, and an optional test-writer specialist",
    workers: 6,
    workerLimit: 6,
    panelMode: "blind-billboard",
    maxPatchCycles: 2,
    orchestrator: {
      agent: "claude",
      mode: "normal (ultracode off)",
      responsibility: "Interfaces with custom MCP server; manages state, lock lifecycles, and stage transitions",
    },
    architect: {
      agent: "codex",
      model: "gpt-6.3-astra",
      transitionModel: "opus",
      transitionEffort: "xhigh",
      label: "GPT-6.3 Astra (temporary) -> Opus (xhigh)",
      responsibility: "Breaks requests into scoped tasks and assigns non-overlapping folder ownership",
    },
    implementation: {
      count: 6,
      agent: "deepseek",
      alibaba: true,
      effort: "high",
      responsibility: "Parallel feature implementation inside locked directories with structured report.md outputs",
    },
    compiler: {
      agent: "antigravity",
      model: "gemini-helium-high",
      effort: "high",
      label: "Gemini Helium (high)",
      responsibility: "Runs once per batch to verify worker reports against real combined.diff and test output before review",
    },
    billboard: [
      { slot: "glm", agent: "glm", model: "glm-5.4", effort: "high", file: "note_glm.md", label: "GLM-5.4" },
      { slot: "qwen", agent: "qwen", model: "qwen4-max", effort: "high", file: "note_qwen.md", label: "Qwen4-Max" },
      { slot: "opus", agent: "claude", model: "opus", effort: "xhigh", file: "note_opus.md", label: "Opus (xhigh)" },
      { slot: "neon", agent: "antigravity", model: "gemini-4-neon-high", effort: "high", file: "note_neon.md", label: "Neon (high)" },
    ],
    finalJudge: {
      agent: "claude",
      model: "opus",
      effort: "xhigh",
      label: "Opus (xhigh)",
      responsibility: "Unlocks billboard, reconciles notes against own verdict, approves patches, clears final push",
    },
    ...specialistDefaults(),
    stages: [
      { id: "plan", label: "Plan" },
      { id: "implement", label: "Implement" },
      { id: "compile", label: "Compile" },
      { id: "billboard", label: "Blind Billboard" },
      { id: "reconcile", label: "Reconcile" },
      { id: "debloat", label: "Debloat" },
      { id: "verify_push", label: "Verify & Push" },
    ],
    roster: ROSTER_HIGH,
  },
});

export function normalizePreset(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  if (value === "") return null;
  const lowered = value.toLowerCase();
  if (lowered === "none") return null;
  if (PRESET_IDS.includes(lowered)) return lowered;
  return undefined;
}

export function isValidPresetChoice(value) {
  return value === null || PRESET_IDS.includes(value);
}

export function getPreset(id) {
  return typeof id === "string" && Object.hasOwn(PRESETS, id) ? PRESETS[id] : null;
}

function isPresetLike(value) {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value)
    && typeof value.id === "string" && getPreset(value.id)
    && value.implementation && typeof value.implementation === "object"
    && Array.isArray(value.roster),
  );
}

/** The guide goes into every chat, so a saved label, which is free text, is replaced by the route it stands for. */
function guideRoleLabel(fields, fallback) {
  if (fields?.override !== true && typeof fields?.label === "string" && fields.label.trim()) return fields.label.trim();
  const override = {};
  for (const key of ROLE_OVERRIDE_KEYS) {
    if (key !== "label" && fields?.[key] !== undefined) override[key] = fields[key];
  }
  return formatRoleOverride(override) || fallback;
}

function clipGuideLabel(value, limit) {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function normalizedRoleOverrideFromMap(role, overrides) {
  if (!isPlainObject(overrides)) return null;
  const settingKey = PRESET_ROLE_SETTING_MAP[role];
  for (const key of [role, settingKey]) {
    if (!key || !Object.hasOwn(overrides, key)) continue;
    const normalized = normalizeRoleOverride(overrides[key]);
    if (normalized) return normalized;
  }
  return null;
}

function roleRouteFromOverride(override, readOnly) {
  const route = { agent: override.agent };
  if (override.model !== undefined) route.model = override.model;
  if (override.effort !== undefined) route.effort = override.effort;
  if (override.alibaba !== undefined) route.alibaba = override.alibaba;
  if (override.provider !== undefined) route.provider = override.provider;
  if (override.profile !== undefined) route.profile = override.profile;
  route.readOnly = readOnly;
  return route;
}

/**
 * Pure route for a specialist role (or the worker role), using saved overrides when present.
 * Unknown roles return null. `test-writer` follows the worker override unless `testWriter` is set.
 */
export function resolveRoleRoute(role, overrides = {}) {
  const key = typeof role === "string" ? role.trim().toLowerCase() : "";
  const canonical = key === "test-writer" || key === "testwriter" || key === "test_writer" ? "test-writer"
    : key === "debloater" ? "debloater"
      : key === "worker" || key === "implementor" ? "worker"
        : null;
  if (!canonical) return null;
  if (canonical === "test-writer") {
    const explicit = normalizedRoleOverrideFromMap("testWriter", overrides);
    const workerOverride = explicit ? null : normalizedRoleOverrideFromMap("worker", overrides);
    return roleRouteFromOverride(explicit || workerOverride || { agent: "deepseek", alibaba: true, effort: "high" }, false);
  }
  if (canonical === "debloater") {
    const explicit = normalizedRoleOverrideFromMap("debloater", overrides);
    return roleRouteFromOverride(explicit || { agent: "deepseek", alibaba: true, effort: "low" }, true);
  }
  const explicit = normalizedRoleOverrideFromMap("worker", overrides);
  return roleRouteFromOverride(explicit || { agent: "deepseek", alibaba: true, effort: "high" }, false);
}

const CALL_ROUTE_KEYS = Object.freeze(["alibaba", "provider", "profile", "model", "effort"]);
/** These agents always run one model and refuse the `model` argument. */
const FIXED_MODEL_AGENTS = new Set(["qwen", "glm"]);

/** A route as the exact tool call to copy. Never shortened: its parts are checked and short, and half a call is useless. */
function guideCall(fields, { role, skill, readOnly = false } = {}) {
  const args = {};
  for (const key of CALL_ROUTE_KEYS) {
    const isFixedModel = key === "model" && FIXED_MODEL_AGENTS.has(fields.agent);
    if (fields[key] !== undefined && fields[key] !== false && !isFixedModel) args[key] = fields[key];
  }
  if (role) args.role = role;
  if (fields.agent !== "gemini") { // the API reader takes neither option
    if (readOnly) args.read_only = true;
    if (skill) args.skills = [skill];
  }
  return `ask_${fields.agent}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ""}`;
}

/**
 * The two reviews that follow every code change in Low and Medium. High tracks its own steps in a run.
 * `isSelf` marks a role that is saved for the calling agent, which the hub cannot call.
 */
export function reviewSteps(preset, { caller } = {}) {
  if (!preset || preset.id === "high") return [];
  return [
    { role: "auditor", step: "audit", skill: "auditing", fields: preset.auditor },
    { role: "debloater", step: "debloat", skill: "debloating", fields: preset.debloater },
  ].map(({ fields, ...step }) => ({
    ...step, isSelf: fields.agent === caller, call: guideCall(fields, { role: step.role, skill: step.skill, readOnly: true }),
  }));
}

/** The call that looks up code, or "" when the reader is the agent that reads the guide. */
function readerCall(preset, caller) {
  const reader = preset.reader?.override === true ? preset.reader : { agent: "gemini" };
  return reader.agent === caller ? "" : guideCall(reader, { readOnly: true });
}

const CHAIN_GUIDE = ' When two or more parts can be built side by side, call pipeline {"action":"parts_start"} if your pipeline tool offers it: '
  + "the hub then runs the workers and steps (1) to (3) by itself, and you answer its questions and land the result.";

/** Low and Medium: what to do, in order, with calls that can be copied. */
function reviewedWorkGuide(preset, { caller, hasChain }) {
  const count = presetWorkerLimit(preset) || 1;
  const { implementation, testWriter } = preset;
  const reader = readerCall(preset, caller);
  const planner = preset.architect.override === true && preset.architect.agent !== caller
    ? `Let ${guideCall(preset.architect, { role: "planner", readOnly: true })} plan it.` : "Plan it yourself.";
  const work = implementation.agent === caller
    ? "Do the work yourself."
    : `Before the first edit, split the work: parts with separate files go to up to ${count} workers as needed, each ${guideCall(implementation)}; do small or linked parts yourself.`;
  const lookUp = reader && ` Before reading a third file to understand code, call ${reader}.`;
  const missingTests = testWriter.agent === caller
    ? "add missing tests"
    : `for missing tests call ${guideCall(testWriter, { role: "test-writer", skill: "testing" })}`;
  const steps = reviewSteps(preset, { caller });
  const [audit, debloat] = steps.map(({ isSelf, step, skill, call }) => (
    isSelf ? `${step} the diff yourself in a separate pass with the ${skill} skill` : call));
  const givenDiff = ["(1)", "(3)"].filter((_, index) => !steps[index].isSelf).join(" and ");
  return `${preset.label} preset: chosen by the user, their permission to call these helpers without asking again. ` +
    `The user's words in the chat win. ${planner} ${work}${lookUp} After changing code, always in this order: ` +
    `(1) ${audit}; (2) fix its blocking and major findings, ${missingTests}, run the tests; (3) ${debloat}, apply what is worth it and test again. ` +
    (givenDiff && `The hub adds the diff to ${givenDiff}. `) + "Skip a step only for questions, documentation or an edit of a few lines, and say so." +
    (hasChain ? CHAIN_GUIDE : "");
}

function workerGuideText(preset) {
  const { implementation } = preset;
  const count = presetWorkerLimit(preset) || 1;
  const base = implementation.override === true
    ? clipGuideLabel(guideRoleLabel(implementation, implementation.agent || "worker"), 40)
    : "DeepSeek Alibaba";
  const routeParts = [];
  if (implementation.alibaba === true) routeParts.push("pass alibaba: true");
  if (implementation.effort) routeParts.push(`effort ${implementation.effort}`);
  const hint = routeParts.length ? ` [${routeParts.join(", ")}]` : "";
  return `${base}${hint}; up to ${count} workers as needed for useful independent non-overlapping tasks`;
}

function specialistLabel(preset, roleKey, fallback) {
  const fields = preset[roleKey];
  if (fields?.override !== true) return fallback;
  return clipGuideLabel(guideRoleLabel(fields, roleKey), 40);
}

function highPresetGuide(preset) {
  const label = (fields, fallback) => clipGuideLabel(guideRoleLabel(fields, fallback), 40);
  // The hub calls the billboard reviewers itself, so their routes may be shortened.
  const customSlots = preset.billboard.filter((slot) => slot.override === true).length;
  const billboard = preset.billboard
    .map((slot) => clipGuideLabel(guideRoleLabel(slot, slot.agent), customSlots > 1 ? 24 : 40)).join(", ");
  const orchestrator = preset.orchestrator.override === true ? `Orchestrator: ${label(preset.orchestrator)}` : "Orchestrator";
  const architect = preset.architect.override === true ? `Architect: ${label(preset.architect)};` : "Architect plans;";
  const compiler = preset.compiler.override === true ? `compiler: ${label(preset.compiler)}` : "Gemini Helium";
  const testWriter = specialistLabel(preset, "testWriter", "");
  return `${preset.label} preset: chosen by the user, their permission to run these helpers without asking again. ` +
    `DevOps pipeline. ${orchestrator} locks/stages. ${architect} workers: ${workerGuideText(preset)}; ` +
    `${compiler} gates combined.diff/compiled_brief.md; blind billboard (${billboard}) locks 4 notes before reveal; ` +
    `final judge: ${label(preset.finalJudge)}; ${testWriter ? `test-writer (${testWriter}) if needed; ` : ""}` +
    `then debloater (${specialistLabel(preset, "debloater", "deepseek alibaba, low")}) pre-push; max ${preset.maxPatchCycles} cycles.`;
}

/**
 * `caller` is the agent that will read the guide: a role saved for that agent is described as its own work. `hasChain`
 * says that the hub can pass parts of the work along by itself.
 */
export function formatPresetGuide(id, overrides = {}, { caller, hasChain = false } = {}) {
  const key = typeof id === "string" ? id : (id && typeof id === "object" ? id.id : undefined);
  const stored = getPreset(key);
  if (!stored) return undefined;
  const safeOverrides = overrides && typeof overrides === "object" && !Array.isArray(overrides) ? overrides : {};
  const hasOverrides = PRESET_ROLE_KEYS.some((role) => Boolean(safeOverrides[role]));
  let preset;
  if (hasOverrides) {
    preset = resolvePreset(key, safeOverrides);
  } else if (id && typeof id === "object" && id !== stored && isPresetLike(id)) {
    preset = id;
  } else {
    preset = stored;
  }
  if (!preset) return undefined;
  return preset.id === "high" ? highPresetGuide(preset) : reviewedWorkGuide(preset, { caller, hasChain });
}

/** What a hook tells an agent after `count` plain searches and file reads in a row. Low and Medium name their helpers. */
export function formatLookupReminder(id, overrides = {}, { caller, count } = {}) {
  const preset = resolvePreset(id, overrides);
  if (!preset) return undefined;
  const isHigh = preset.id === "high"; // its run assigns the helpers
  const reader = isHigh ? "" : readerCall(preset, caller);
  const { implementation } = preset;
  return `[agent-hub reminder] ${count} plain searches or file reads in a row, and all of that text stays in your context. ` +
    "The hub's search tools return only the lines that matter: hybrid_search first, then symbol_context or get_symbol_source." +
    (reader && ` For a question across several files, call ${reader}.`) +
    (isHigh || implementation.agent === caller ? "" : ` Parts with separate files can go to ${guideCall(implementation)}.`) +
    " Carry on if you already know the exact place.";
}

/** Fresh preset guidance from saved settings, always re-reading the current preset and overrides. */
export function formatPresetGuideFromSettings(settings) {
  try {
    const preset = normalizePreset(settings?.preset);
    if (!preset) return undefined;
    return formatPresetGuide(preset, presetOverridesFromSettings(settings));
  } catch {
    return undefined;
  }
}
