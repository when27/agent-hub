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
    model: "GPT-6.3 Astra (temporary) -> Opus 5.5 (xhigh)",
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
    model: "GLM-5.4, Qwen4-Max, Opus 5.5 (xhigh), Neon (high)",
    setting: "4-family blind notes after compiled_brief.md and combined.diff",
    responsibility: "Submits evidence-gated findings without seeing other slots",
  },
  {
    stage: "Final Judge",
    model: "Opus 5.5 (xhigh)",
    setting: "xhigh effort",
    responsibility: "Unlocks billboard, reconciles notes against own verdict, approves patches, clears final push",
  },
];

function deepFreeze(value) {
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
  const implementation = { ...preset.implementation };
  for (const key of ROLE_OVERRIDE_KEYS) delete implementation[key];
  Object.assign(implementation, roleOverrideFields(override), { override: true });
  implementation.label ??= formatRoleOverride(override);
  preset.implementation = implementation;
  const row = Array.isArray(preset.roster) ? preset.roster.find((item) => item.stage === "Implementation") : undefined;
  if (!row) return;
  const routeParts = roleRouteParts(override);
  if (!routeParts.length) routeParts.push(override.agent === "deepseek" ? "Native route" : "Custom route");
  row.model = `${roleRowLabel(override)} (up to ${count} worker${count === 1 ? "" : "s"} as needed${override.effort ? `, ${override.effort} effort` : ""})`;
  row.setting = routeParts.join(", ");
}

function applyAuditorOverride(preset, override) {
  const auditorKey = preset.id === "high" ? "finalJudge" : "auditor";
  const current = preset[auditorKey];
  if (!current || typeof current !== "object") return;
  const updated = { ...current };
  for (const key of ROLE_OVERRIDE_KEYS) delete updated[key];
  Object.assign(updated, roleOverrideFields(override), { override: true });
  updated.label ??= formatRoleOverride(override);
  preset[auditorKey] = updated;
  const stage = preset.id === "high" ? "Final Judge" : "Auditor";
  const row = Array.isArray(preset.roster) ? preset.roster.find((item) => item.stage === stage) : undefined;
  if (!row) return;
  const parts = roleRouteParts(override);
  if (override.effort) parts.push(`${override.effort} effort`);
  row.model = roleRowLabel(override);
  row.setting = parts.length ? parts.join(", ") : "Custom override";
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

function applyReaderOverride(preset, override) {
  if (!preset.reader || typeof preset.reader !== "object") return;
  preset.reader = applyRoleFieldsOverride(preset.reader, override);
  updateRoleRosterRow(preset, "Reader", override);
}

function applyOrchestratorOverride(preset, override) {
  if (!preset.orchestrator || typeof preset.orchestrator !== "object") return;
  preset.orchestrator = applyRoleFieldsOverride(preset.orchestrator, override);
  updateRoleRosterRow(preset, "Orchestrator", override);
}

function applyArchitectOverride(preset, override) {
  if (!preset.architect || typeof preset.architect !== "object") return;
  preset.architect = applyRoleFieldsOverride(preset.architect, override);
  updateRoleRosterRow(preset, "Architect (Planner)", override);
}

function applyCompilerOverride(preset, override) {
  if (!preset.compiler || typeof preset.compiler !== "object") return;
  preset.compiler = applyRoleFieldsOverride(preset.compiler, override);
  updateRoleRosterRow(preset, "Compiler / Gate", override);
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
  if (normalized.reader) applyReaderOverride(resolved, normalized.reader);
  if (normalized.auditor) applyAuditorOverride(resolved, normalized.auditor);
  if (normalized.orchestrator) applyOrchestratorOverride(resolved, normalized.orchestrator);
  if (normalized.architect) applyArchitectOverride(resolved, normalized.architect);
  if (normalized.compiler) applyCompilerOverride(resolved, normalized.compiler);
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
    summary: "1 Architect, up to 2 DeepSeek workers as needed (Alibaba, high effort), 1 reader (Gemini/Helium), 1 auditor (GPT-6.3 Astra), optional test-writer/debloater specialists",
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
    summary: "1 Architect, up to 6 DeepSeek workers as needed (Alibaba, high effort), 1 reader (Gemini/Helium), 1 auditor (GPT-6.3 Astra), optional test-writer/debloater specialists",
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
    summary: "Single-branch multi-model DevOps pipeline with up to 6 DeepSeek workers as needed, Helium diff gate, 4-family blind billboard, Opus Final Judge, and optional test-writer/debloater specialists",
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
      transitionModel: "opus-5.5",
      transitionEffort: "xhigh",
      label: "GPT-6.3 Astra (temporary) -> Opus 5.5 (xhigh)",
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
      { slot: "opus", agent: "claude", model: "opus", effort: "xhigh", file: "note_opus.md", label: "Opus 5.5 (xhigh)" },
      { slot: "neon", agent: "antigravity", model: "gemini-4-neon-high", effort: "high", file: "note_neon.md", label: "Neon (high)" },
    ],
    finalJudge: {
      agent: "claude",
      model: "opus",
      effort: "xhigh",
      label: "Opus 5.5 (xhigh)",
      responsibility: "Unlocks billboard, reconciles notes against own verdict, approves patches, clears final push",
    },
    ...specialistDefaults(),
    stages: [
      { id: "plan", label: "Plan" },
      { id: "implement", label: "Implement" },
      { id: "compile", label: "Compile" },
      { id: "billboard", label: "Blind Billboard" },
      { id: "reconcile", label: "Reconcile" },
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

function guideRoleLabel(fields, fallback) {
  if (fields && typeof fields.label === "string" && fields.label.trim()) return fields.label.trim();
  const override = {};
  for (const key of ROLE_OVERRIDE_KEYS) {
    if (fields?.[key] !== undefined) override[key] = fields[key];
  }
  return formatRoleOverride(override) || fallback;
}

function clipGuideLabel(value, limit = 80) {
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

function workerGuideText(preset, implementation, labelLimit = 80) {
  const count = presetWorkerLimit(preset) || implementation.count || 1;
  const customWorker = implementation.override === true;
  const base = customWorker
    ? clipGuideLabel(guideRoleLabel(implementation, implementation.agent || "worker"), labelLimit)
    : "DeepSeek Alibaba";
  const routeParts = [];
  if (implementation.alibaba === true) routeParts.push("pass alibaba: true");
  if (implementation.effort) routeParts.push(`effort ${implementation.effort}`);
  const hint = routeParts.length ? ` [${routeParts.join(", ")}]` : "";
  const tail = preset.id === "high"
    ? `; up to ${count} workers as needed for useful independent non-overlapping tasks`
    : `; up to ${count} workers as needed only for useful independent non-overlapping assignments`;
  return `${base}${hint}${tail}`;
}

function specialistGuideText(preset) {
  const customTestWriter = preset.testWriter?.override === true;
  const customDebloater = preset.debloater?.override === true;
  if (!customTestWriter && !customDebloater) return "Specialists: ask_* role test-writer/debloater.";
  const limit = preset.id === "high" ? 24 : 40;
  const testWriter = customTestWriter ? clipGuideLabel(guideRoleLabel(preset.testWriter, "test-writer"), limit) : undefined;
  const debloater = customDebloater ? clipGuideLabel(guideRoleLabel(preset.debloater, "debloater"), limit) : undefined;
  return `Specialists: ask_* role test-writer${testWriter ? ` (${testWriter})` : ""}, debloater${debloater ? ` (${debloater})` : ""}.`;
}

export function formatPresetGuide(id, overrides = {}) {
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
  const auditorKey = preset.id === "high" ? "finalJudge" : "auditor";
  const implementation = preset.implementation || {};
  const auditor = preset[auditorKey] || {};
  const customReader = preset.reader?.override === true;
  const customAuditor = auditor.override === true;
  const customOrchestrator = preset.orchestrator?.override === true;
  const customArchitect = preset.architect?.override === true;
  const customCompiler = preset.compiler?.override === true;
  if (preset.id === "high") {
    const customBillboardCount = Array.isArray(preset.billboard)
      ? preset.billboard.filter((slot) => slot?.override === true).length
      : 0;
    const billboardLabelLimit = customBillboardCount > 1 ? 24 : 40;
    const labels = (Array.isArray(preset.billboard) ? preset.billboard : [])
      .map((slot) => clipGuideLabel(slot.label, billboardLabelLimit))
      .join(", ");
    const orchestratorLabel = clipGuideLabel(guideRoleLabel(preset.orchestrator, preset.orchestrator?.agent || "orchestrator"), 40);
    const architectLabel = clipGuideLabel(guideRoleLabel(preset.architect, preset.architect?.label || "architect"), 40);
    const compilerLabel = clipGuideLabel(guideRoleLabel(preset.compiler, preset.compiler?.agent || "compiler"), 40);
    const compactAuditor = clipGuideLabel(guideRoleLabel(auditor, auditor.agent || "final judge"), 32);
    const orchestratorText = customOrchestrator
      ? `Orchestrator: ${orchestratorLabel} locks/stages.`
      : "Orchestrator locks/stages.";
    const architectText = customArchitect
      ? `Architect: ${architectLabel};`
      : "Architect plans;";
    const compilerText = customCompiler
      ? `compiler: ${compilerLabel} gates combined.diff/compiled_brief.md;`
      : "Gemini Helium gates combined.diff/compiled_brief.md;";
    return `${preset.label} preset: DevOps pipeline. ${orchestratorText} ${architectText} workers: ${workerGuideText(preset, implementation, 32)}; ${compilerText} blind billboard (${labels}) locks 4 notes before reveal; final judge: ${compactAuditor}; max ${preset.maxPatchCycles} cycles. ${specialistGuideText(preset)}`;
  }
  const architectLabel = customArchitect
    ? clipGuideLabel(guideRoleLabel(preset.architect, preset.architect?.label || "architect"))
    : preset.architect.label;
  const readerText = customReader
    ? `reader: ${clipGuideLabel(guideRoleLabel(preset.reader, preset.reader?.agent || "reader"))}`
    : `reader ${preset.reader.label}`;
  const auditorLabel = customAuditor
    ? clipGuideLabel(guideRoleLabel(auditor, auditor.agent || "auditor"))
    : (auditor.label || "auditor");
  return `${preset.label} preset: ${architectLabel}; workers: ${workerGuideText(preset, implementation)}; ${readerText}; auditor: ${auditorLabel}. ${specialistGuideText(preset)} Standard panel, ${preset.maxPatchCycles} patch cycles. Keep edits inside assigned folder locks and report changed files.`;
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
