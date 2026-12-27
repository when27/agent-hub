// Pure state model for the Harness Hub page.
// No DOM access so it runs directly in node --test.
import { hasCardMarks, hideClosedCards, refreshCardMarks } from "./cards.js";

export const HARNESS_LABELS = Object.freeze({
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  deepseek: "DeepSeek Harness",
});

export const ROLES = Object.freeze(["reader", "planner", "implementor", "auditor", "test-writer", "merger", "debloater"]);

export const ROLE_LABELS = Object.freeze({
  architect: "Architect",
  reader: "Reader",
  planner: "Planner",
  implementor: "Implementor",
  auditor: "Auditor",
  "test-writer": "Test Writer",
  merger: "Merger",
  debloater: "Debloater",
  process: "AI Program",
});

export const STATUS_LABELS = Object.freeze({
  working: "working",
  running: "working",
  done: "done",
  failed: "failed",
  timeout: "timed out",
  cancelled: "cancelled",
  stopped: "stopped",
  idle: "idle",
  closed: "closed",
});

export const DEFAULT_SETTINGS = Object.freeze({
  open: "prompt",
  reopen: "new-chat",
  theme: "system",
  show: "task",
  closeWithHarnesses: true,
  alwaysOnTop: false,
  minimap: true,
  preset: null,
  presetWorker: null,
  presetReader: null,
  presetAuditor: null,
  presetArchitect: null,
  presetOrchestrator: null,
  presetCompiler: null,
  presetBillboardGlm: null,
  presetBillboardQwen: null,
  presetBillboardOpus: null,
  presetBillboardNeon: null,
  presetTestWriter: null,
  presetDebloater: null,
});

const SETTING_CHOICES = Object.freeze({
  open: ["prompt", "helpers", "never"],
  reopen: ["new-chat", "prompt"],
  theme: ["system", "light", "dark"],
  show: ["task", "active", "all"],
  closeWithHarnesses: [true, false],
  alwaysOnTop: [true, false],
  minimap: [true, false],
  preset: [null, "low", "medium", "high"],
});

const DEBLOATER_ROW = Object.freeze({
  role: "Debloater", model: "DeepSeek Alibaba (low, read-only)", count: 1,
  notes: "Runs after the audit fixes: finds dead code, duplication and slow paths without changing behavior.",
});

export const OPERATION_PRESETS = Object.freeze({
  low: Object.freeze({
    id: "low",
    label: "Low",
    summary: "Small, focused task with up to 2 DeepSeek workers as needed, one auditor and a final debloat step.",
    workers: 2,
    reader: "Gemini / Helium",
    auditor: "GPT-6.3 Astra",
    billboard: false,
    maxPatchCycles: 0,
    roster: Object.freeze([
      Object.freeze({ role: "Architect", model: "User's harness", count: 1, notes: "Plans the task and reviews the result." }),
      Object.freeze({ role: "Implementor", model: "DeepSeek", count: 2, notes: "Up to 2 workers as needed on scoped files." }),
      Object.freeze({ role: "Reader", model: "Gemini / Helium", count: 1, notes: "Read-only research and context gathering." }),
      Object.freeze({ role: "Auditor", model: "GPT-6.3 Astra", count: 1, notes: "Audits the changes before hand-off." }),
      DEBLOATER_ROW,
    ]),
  }),
  medium: Object.freeze({
    id: "medium",
    label: "Medium",
    summary: "Standard feature work with up to 6 DeepSeek workers as needed, an independent audit and a final debloat step.",
    workers: 6,
    reader: "Gemini / Helium",
    auditor: "GPT-6.3 Astra",
    billboard: false,
    maxPatchCycles: 0,
    roster: Object.freeze([
      Object.freeze({ role: "Architect", model: "User's harness", count: 1, notes: "Plans the task and reviews the result." }),
      Object.freeze({ role: "Implementor", model: "DeepSeek", count: 6, notes: "Up to 6 workers as needed, working in parallel by area." }),
      Object.freeze({ role: "Reader", model: "Gemini / Helium", count: 1, notes: "Read-only research and context gathering." }),
      Object.freeze({ role: "Auditor", model: "GPT-6.3 Astra", count: 1, notes: "Audits the changes before hand-off." }),
      DEBLOATER_ROW,
    ]),
  }),
  high: Object.freeze({
    id: "high",
    label: "High",
    summary: "Single-branch multi-model DevOps pipeline with up to 6 DeepSeek workers as needed, a blind billboard, an Opus judge, and a debloat step before push.",
    workers: 6,
    reader: "Gemini Helium (high)",
    auditor: "Opus (xhigh)",
    billboard: true,
    maxPatchCycles: 2,
    stages: Object.freeze([
      "Plan & Lock",
      "Workers (up to 6)",
      "Compile & Diff",
      "Blind Billboard",
      "Opus Judge",
      "Debloat",
      "Re-Verify & Push",
    ]),
    billboardSlots: Object.freeze([
      "GLM-5.4",
      "Qwen4-Max",
      "Neon (high)",
      "Opus (xhigh)",
    ]),
    roster: Object.freeze([
      Object.freeze({ role: "Orchestrator", model: "Normal Claude (ultracode off)", count: 1, notes: "Coordinates the single-branch run." }),
      Object.freeze({ role: "Architect (Planner)", model: "GPT-6.3 Astra (temporary) → Opus (xhigh)", count: 1, notes: "Plans, then locks the implementation directories." }),
      Object.freeze({ role: "Implementation", model: "DeepSeek workers (Alibaba, locked directories)", count: 6, notes: "Up to 6 workers as needed; each writes report.md and scratch/ in its locked directory." }),
      Object.freeze({ role: "Compiler / Gate", model: "Gemini Helium (high)", count: 1, notes: "Verifies reports against raw combined.diff and test output." }),
      Object.freeze({ role: "Blind Billboard", model: "GLM-5.4 · Qwen4-Max · Opus (xhigh) · Neon (high)", count: 4, notes: "Read-isolated model families until all 4 slots lock in." }),
      Object.freeze({ role: "Final Judge", model: "Opus (xhigh)", count: 1, notes: "Unlocks billboard, reconciles accept/reject/defer, dispatches blocking fixes, hard cap 2 patch cycles." }),
      DEBLOATER_ROW,
    ]),
  }),
});

const END_STATUSES = new Set(["done", "failed", "timeout", "cancelled", "stopped"]);
const SESSION_STATUSES = new Set(["working", "idle", "closed"]);
const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
const ITEM_STATES = new Set(["running", "done", "failed"]);
const MAX_ITEMS = 400;
export const MAX_PROCESSES = 100;
export const PROCESS_SOURCE_LABELS = Object.freeze({
  mcp: "MCP native",
  foreign: "Foreign AI",
  unknown: "Unknown",
});
export const PROCESS_STATUS_LABELS = Object.freeze({
  working: "working",
  idle: "idle",
  unknown: "unknown",
});
// "loading" can still carry restored records from a previous window snapshot.
const PROCESS_STATES = new Set(["loading", "ready", "unavailable", "empty"]);
const PROCESS_SOURCES = new Set(["mcp", "foreign", "unknown"]);
const PROCESS_STATUSES = new Set(["working", "idle", "unknown"]);
const PROCESS_ID_MAX = 200;
const PROCESS_HARNESS_MAX = 64;
const PROCESS_NAME_MAX = 120;
const PROCESS_DESCRIPTION_MAX = 400;
const PROCESS_LINKS_MAX = 30;
const CHAT_TITLE_MAX = 80;
const CONTROL_TEXT_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const PROCESS_ID_BAD_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const ORPHAN_SESSION_PREFIX = "orphan:";
const ROLE_OVERRIDE_KEYS = Object.freeze(["agent", "model", "effort", "alibaba", "provider", "profile", "label"]);
const ROLE_OVERRIDE_KEY_SET = new Set(ROLE_OVERRIDE_KEYS);
export const ROLE_OVERRIDE_SETTINGS = Object.freeze([
  "presetWorker",
  "presetReader",
  "presetAuditor",
  "presetArchitect",
  "presetOrchestrator",
  "presetCompiler",
  "presetBillboardGlm",
  "presetBillboardQwen",
  "presetBillboardOpus",
  "presetBillboardNeon",
  "presetTestWriter",
  "presetDebloater",
]);
const ROLE_AGENT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ROLE_EFFORT_PATTERN = /^[a-z0-9_-]{1,32}$/i;
const ROLE_PROFILES = new Set(["desktop", "headless"]);
const ROLE_TEXT_MAX = 120;
const ROLE_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainRecord(value) {
  if (!isPlainObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeRoleText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= ROLE_TEXT_MAX && !ROLE_CONTROL_PATTERN.test(value);
}

/**
 * Validate and normalize a role override (preferred worker or auditor) to the backend contract.
 * Returns null for "preset default", the canonical object when valid, or undefined when invalid.
 */
export function normalizeRoleOverride(value) {
  if (value === null) return null;
  if (!isPlainRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!ROLE_OVERRIDE_KEY_SET.has(key)) return undefined;
  }

  const out = {};
  if (!Object.hasOwn(value, "agent") || typeof value.agent !== "string" || !ROLE_AGENT_PATTERN.test(value.agent)) {
    return undefined;
  }
  out.agent = value.agent;
  if (Object.hasOwn(value, "model")) {
    if (!isSafeRoleText(value.model) || /\s/.test(value.model)) return undefined;
    out.model = value.model;
  }
  if (Object.hasOwn(value, "effort")) {
    if (typeof value.effort !== "string" || !ROLE_EFFORT_PATTERN.test(value.effort)) return undefined;
    out.effort = value.effort;
  }
  if (Object.hasOwn(value, "alibaba")) {
    if (typeof value.alibaba !== "boolean") return undefined;
    out.alibaba = value.alibaba;
  }
  if (Object.hasOwn(value, "provider")) {
    if (typeof value.provider !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value.provider)) return undefined;
    out.provider = value.provider;
  }
  if (Object.hasOwn(value, "profile")) {
    if (!ROLE_PROFILES.has(value.profile)) return undefined;
    out.profile = value.profile;
  }
  if (Object.hasOwn(value, "label")) {
    if (typeof value.label !== "string" || value.label.length > ROLE_TEXT_MAX || ROLE_CONTROL_PATTERN.test(value.label)) return undefined;
    const label = value.label.trim();
    if (!label) return undefined;
    out.label = label;
  }

  if (Object.hasOwn(out, "alibaba") && (Object.hasOwn(out, "provider") || Object.hasOwn(out, "model") || Object.hasOwn(out, "profile"))) {
    return undefined;
  }
  if (Object.hasOwn(out, "provider") && !Object.hasOwn(out, "model")) return undefined;
  if (Object.hasOwn(out, "profile") && (!Object.hasOwn(out, "provider") || !Object.hasOwn(out, "model"))) {
    return undefined;
  }
  return out;
}

/** Whether the saved preset and all role models are exactly those of a preset template. */
export function isTemplateInUse(template, settings) {
  const routes = (values) => ROLE_OVERRIDE_SETTINGS.map((key) => normalizeRoleOverride(values[key] ?? null) ?? null);
  return (settings.preset ?? null) === template.settings.preset
    && JSON.stringify(routes(settings)) === JSON.stringify(routes(template.settings));
}

export function createState() {
  return {
    connected: false,
    closed: false,
    hello: null,
    update: null,
    agentApps: "",
    settings: { ...DEFAULT_SETTINGS },
    hubSettings: { rev: 0, settings: {} }, // the newest ones that the hub sent
    openHarnesses: null,
    processes: [],
    processesState: "loading",
    sessions: new Map(),
    calls: new Map(),
    pipeline: { runs: [], activeRunId: null },
    models: { loading: false, error: null, workers: [], auditors: [], agents: [], generatedAt: null },
    callSeq: 0,
    lastEventAt: 0,
  };
}

export function mergeSettings(target, incoming) {
  if (!isPlainObject(incoming)) return false;
  let changed = false;
  for (const [key, allowed] of Object.entries(SETTING_CHOICES)) {
    if (!Object.hasOwn(incoming, key)) continue;
    const value = incoming[key];
    if (!allowed.includes(value)) continue;
    if (target[key] !== value) {
      target[key] = value;
      changed = true;
    }
  }
  for (const key of ROLE_OVERRIDE_SETTINGS) {
    if (!Object.hasOwn(incoming, key)) continue;
    const next = normalizeRoleOverride(incoming[key]);
    if (next === undefined) continue;
    const current = normalizeRoleOverride(target[key] ?? null);
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      target[key] = next;
      changed = true;
    }
  }
  return changed;
}

/**
 * Take in the settings of the hub, from a message or from the answer to a save. Those come over different connections, so an
 * older one can arrive last. Then the newest one still counts.
 */
function takeHubSettings(state, { settings, settingsRev }) {
  if (!isPlainObject(settings)) return false;
  const rev = Number.isSafeInteger(settingsRev) ? settingsRev : state.hubSettings.rev;
  if (rev >= state.hubSettings.rev) state.hubSettings = { rev, settings };
  return mergeSettings(state.settings, state.hubSettings.settings);
}

/** Short label for a role override, e.g. "GPT-6.3 Astra (high)" or "deepseek (alibaba, max)". */
export function formatRoleOverrideLabel(override) {
  const clean = normalizeRoleOverride(override ?? null);
  if (!clean) return "Preset default";
  let base = clean.label || "";
  if (!base) {
    if (clean.alibaba === true) base = clean.agent || "alibaba";
    else if (clean.provider && clean.model) base = `${clean.provider}/${clean.model}`;
    else base = clean.model || clean.agent || clean.provider || "Custom override";
  }
  const details = [];
  if (clean.alibaba === true && !/alibaba/i.test(base)) details.push("alibaba");
  if (clean.effort) details.push(clean.effort);
  return details.length > 0 ? `${base} (${details.join(", ")})` : base;
}

/**
 * Display labels for the four Blind Billboard slots in [glm, qwen, opus, neon] order.
 * `OPERATION_PRESETS.high.billboardSlots` stores them as [glm, qwen, neon, opus], so match by slot.
 */
export function resolveBillboardSlotLabels(overrides = {}) {
  const source = isPlainRecord(overrides) ? overrides : {};
  const defaults = OPERATION_PRESETS.high.billboardSlots;
  const defaultAt = (index, fallback) => (
    typeof defaults?.[index] === "string" && defaults[index] ? defaults[index] : fallback
  );
  const labelFor = (key, fallback) => {
    const clean = normalizeRoleOverride(source[key] ?? null);
    return clean ? formatRoleOverrideLabel(clean) : fallback;
  };
  return [
    labelFor("presetBillboardGlm", defaultAt(0, "GLM-5.4")),
    labelFor("presetBillboardQwen", defaultAt(1, "Qwen4-Max")),
    labelFor("presetBillboardOpus", defaultAt(3, "Opus (xhigh)")),
    labelFor("presetBillboardNeon", defaultAt(2, "Neon (high)")),
  ];
}

/**
 * The preset's roster rows reflecting every valid preset role override.
 * Never mutates the frozen presets.
 */
export function resolvePresetRoster(presetId, overrides = {}) {
  const preset = typeof presetId === "string" && Object.hasOwn(OPERATION_PRESETS, presetId)
    ? OPERATION_PRESETS[presetId]
    : null;
  if (!preset) return [];
  const source = isPlainRecord(overrides) ? overrides : {};
  const labelFor = (key) => {
    const clean = normalizeRoleOverride(source[key] ?? null);
    return clean ? formatRoleOverrideLabel(clean) : "";
  };
  const workerLabel = labelFor("presetWorker");
  const readerLabel = labelFor("presetReader");
  const auditorLabel = labelFor("presetAuditor");
  const architectLabel = labelFor("presetArchitect");
  const orchestratorLabel = labelFor("presetOrchestrator");
  const compilerLabel = labelFor("presetCompiler");
  const debloaterLabel = labelFor("presetDebloater");
  const billboardActive = ["presetBillboardGlm", "presetBillboardQwen", "presetBillboardOpus", "presetBillboardNeon"]
    .some((key) => Boolean(normalizeRoleOverride(source[key] ?? null)));
  const billboardLabel = billboardActive ? resolveBillboardSlotLabels(source).join(" · ") : "";
  return preset.roster.map((row) => {
    let model = "";
    if (workerLabel && (row.role === "Implementor" || row.role === "Implementation")) model = workerLabel;
    else if (readerLabel && row.role === "Reader") model = readerLabel;
    else if (auditorLabel && (row.role === "Auditor" || row.role === "Final Judge")) model = auditorLabel;
    else if (architectLabel && (row.role === "Architect" || row.role === "Architect (Planner)")) model = architectLabel;
    else if (orchestratorLabel && row.role === "Orchestrator") model = orchestratorLabel;
    else if (compilerLabel && row.role === "Compiler / Gate") model = compilerLabel;
    else if (billboardLabel && row.role === "Blind Billboard") model = billboardLabel;
    else if (debloaterLabel && row.role === "Debloater") model = debloaterLabel;
    return model ? { ...row, model } : { ...row };
  });
}

/**
 * Concise built-in default label for a preset role override setting.
 * Low and Medium keep their own defaults; High (and any unknown preset) uses the high defaults.
 */
export function presetDefaultRoleLabel(presetId, settingKey, settings = null) {
  const lowOrMedium = presetId === "low" || presetId === "medium";
  switch (settingKey) {
    case "presetWorker":
      return "DeepSeek Alibaba · high";
    case "presetReader":
      return "Gemini / Helium";
    case "presetAuditor":
      return lowOrMedium ? "GPT-6.3 Astra · high" : "Opus · xhigh";
    case "presetArchitect":
      return lowOrMedium ? "User's harness" : "GPT-6.3 Astra → Opus · xhigh";
    case "presetOrchestrator":
      return "Normal Claude · ultracode off";
    case "presetCompiler":
      return "Gemini Helium · high";
    case "presetBillboardGlm":
      return "GLM-5.4 · high";
    case "presetBillboardQwen":
      return "Qwen4-Max · high";
    case "presetBillboardOpus":
      return "Opus · xhigh";
    case "presetBillboardNeon":
      return "Neon · high";
    case "presetTestWriter":
      if (settings && isPlainRecord(settings)) {
        const worker = normalizeRoleOverride(settings.presetWorker ?? null);
        if (worker) return `${formatRoleOverrideLabel(worker)} · inherits worker`;
      }
      return "DeepSeek Alibaba · high";
    case "presetDebloater":
      return "DeepSeek Alibaba · low (read-only)";
    default:
      return "";
  }
}

const PIPELINE_STAGE_IDS = Object.freeze([
  "plan",
  "implement",
  "compile",
  "billboard",
  "reconcile",
  "debloat",
  "verify_push",
]);
const PIPELINE_FINISHED_VALUES = new Set([
  "ready_to_push",
  "completed",
  "complete",
  "done",
  "finished",
  "success",
  "succeeded",
  "passed",
]);
const PIPELINE_FAILED_VALUES = new Set(["escalated", "failed", "error", "errored", "timeout"]);

/**
 * Map the backend pipeline stage id and run status to the seven display stages.
 * Uses exact stage ids so "implement", "reconcile" and "escalated" never match a label by accident.
 */
export function resolvePipelineStages(stage, status) {
  const stageId = typeof stage === "string" ? stage.trim().toLowerCase() : "";
  const runStatus = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (PIPELINE_FINISHED_VALUES.has(stageId) || PIPELINE_FINISHED_VALUES.has(runStatus)) {
    return PIPELINE_STAGE_IDS.map(() => "done");
  }
  if (PIPELINE_FAILED_VALUES.has(stageId) || PIPELINE_FAILED_VALUES.has(runStatus)) {
    const knownIndex = PIPELINE_STAGE_IDS.indexOf(stageId);
    const failedIndex = knownIndex >= 0 ? knownIndex : PIPELINE_STAGE_IDS.length - 1;
    return PIPELINE_STAGE_IDS.map((_, index) => {
      if (index < failedIndex) return "done";
      if (index === failedIndex) return "failed";
      return "pending";
    });
  }
  const knownIndex = PIPELINE_STAGE_IDS.indexOf(stageId);
  const activeIndex = knownIndex >= 0 ? knownIndex : 0;
  return PIPELINE_STAGE_IDS.map((_, index) => {
    if (index < activeIndex) return "done";
    if (index === activeIndex) return "active";
    return "pending";
  });
}

/** Unique selection key for a pipeline run across project folders. */
export function pipelineRunKey(run) {
  if (!isPlainObject(run)) return "";
  if (typeof run.key === "string" && run.key) return run.key;
  if (typeof run.id !== "string" || !run.id) return "";
  return typeof run.folder === "string" && run.folder ? `${run.folder}:${run.id}` : run.id;
}

export function harnessLabel(harness) {
  if (typeof harness !== "string" || !harness) return "Unknown harness";
  return Object.hasOwn(HARNESS_LABELS, harness) ? HARNESS_LABELS[harness] : harness;
}

export function roleLabel(role) {
  if (typeof role !== "string" || !role) return "Helper";
  return Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : role;
}

export function statusLabel(status) {
  if (typeof status !== "string") return "idle";
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : status;
}

export function folderShort(folder) {
  if (typeof folder !== "string" || !folder.trim()) return "";
  const parts = folder.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return parts.join("/");
  return parts.slice(-2).join("/");
}

export function formatElapsed(startedAt, endedAt, nowMs = Date.now()) {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return "0s";
  const end = Number.isFinite(endedAt) && endedAt > 0 ? endedAt : nowMs;
  const totalSec = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function cleanProcessText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.replace(CONTROL_TEXT_PATTERN, " ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The chat keys or call ids that a process record names. */
function cleanProcessLinks(value) {
  if (!Array.isArray(value)) return [];
  const clean = value.filter((id) => typeof id === "string" && id && id.length <= PROCESS_ID_MAX && !PROCESS_ID_BAD_PATTERN.test(id));
  return [...new Set(clean)].slice(0, PROCESS_LINKS_MAX);
}

function normalizeProcessEntry(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string") return null;
  const id = raw.id.trim();
  if (!id || id.length > PROCESS_ID_MAX || PROCESS_ID_BAD_PATTERN.test(id)) return null;
  let pid = null;
  if (raw.pid !== null) {
    if (!Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
    pid = raw.pid;
  }
  const source = PROCESS_SOURCES.has(raw.source) ? raw.source : "unknown";
  const status = PROCESS_STATUSES.has(raw.status) ? raw.status : "unknown";
  return {
    id,
    pid,
    harness: cleanProcessText(raw.harness, PROCESS_HARNESS_MAX) || "unknown",
    name: cleanProcessText(raw.name, PROCESS_NAME_MAX),
    source,
    status,
    description: cleanProcessText(raw.description, PROCESS_DESCRIPTION_MAX),
    lastSeenAt: Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : null,
    chats: cleanProcessLinks(raw.chats),
    calls: cleanProcessLinks(raw.calls),
  };
}

/** Settings values a delayed pipeline refresh may safely merge without reverting a pending save. */
export function pipelineSettingsUpdates(record, keys, startRevisions, {
  revisionFor = () => 0,
  isPending = () => false,
  pendingAtStart = new Set(),
} = {}) {
  const updates = {};
  for (const key of keys) {
    if (!record || !Object.hasOwn(record, key)) continue;
    if (pendingAtStart.has(key) || isPending(key)) continue;
    if (revisionFor(key) !== startRevisions?.get?.(key)) continue;
    updates[key] = record[key];
  }
  return updates;
}

/**
 * Validate a process list from the backend. Malformed entries are dropped, duplicate ids keep
 * the last entry, and at most MAX_PROCESSES instances survive. Instances with different ids
 * stay separate even when they belong to the same harness.
 */
export function normalizeProcessList(raw) {
  if (!Array.isArray(raw)) return [];
  const byId = new Map();
  for (const entry of raw) {
    const process = normalizeProcessEntry(entry);
    if (!process) continue;
    if (!byId.has(process.id) && byId.size >= MAX_PROCESSES) continue;
    byId.set(process.id, process);
  }
  return [...byId.values()];
}

/** Friendly harness or application name for one AI process instance. */
export function processDisplayName(process) {
  if (!isPlainObject(process)) return "AI process";
  const harness = typeof process.harness === "string" ? process.harness.trim() : "";
  const name = typeof process.name === "string" ? process.name.trim() : "";
  if (harness && Object.hasOwn(HARNESS_LABELS, harness)) return HARNESS_LABELS[harness];
  if (name) return name;
  if (harness && harness !== "unknown") return harness;
  return "AI process";
}

/** "MCP native" only for MCP-backed instances; everything else stays clearly labelled. */
export function processSourceLabel(source) {
  return Object.hasOwn(PROCESS_SOURCE_LABELS, source) ? PROCESS_SOURCE_LABELS[source] : PROCESS_SOURCE_LABELS.unknown;
}

export function processStatusLabel(status) {
  return Object.hasOwn(PROCESS_STATUS_LABELS, status) ? PROCESS_STATUS_LABELS[status] : "unknown";
}

/** PID line for an instance; hub sessions without an OS process keep their own wording. */
export function processPidLabel(pid) {
  return Number.isSafeInteger(pid) && pid > 0 ? `PID ${pid}` : "Session · no PID";
}

/** What an instance is doing, with a truthful fallback when no activity was reported. */
export function processDescription(process) {
  const description = isPlainObject(process) ? cleanProcessText(process.description, PROCESS_DESCRIPTION_MAX) : "";
  if (description) return description;
  if (process?.source === "mcp") {
    return process.status === "working" ? "Working through MCP" : "Connected through MCP · activity unavailable";
  }
  return "Running externally · activity unavailable";
}

/** What the list of other AI programs says instead of rows, "" when it has some. */
export function otherProgramsMessage(processesState, count) {
  if (count > 0) return "";
  if (processesState === "unavailable") return "AI programs can't be detected right now.";
  return processesState === "loading" ? "Looking for AI programs…" : "No other AI programs open.";
}

/** The id under which the Inspector shows an AI program. */
export function processNodeId(processId) {
  return `process:${typeof processId === "string" ? processId : ""}`;
}

/** The canvas nodes that a process record names, whether they are on the canvas or not. */
export function processLinkIds(proc) {
  return [...(proc?.chats ?? []).map(sessionNodeId), ...(proc?.calls ?? []).map(callNodeId)];
}

/** The process records that run, or ran, the chat or helper of this canvas node. */
export function processesOfNode(state, nodeId) {
  return (Array.isArray(state?.processes) ? state.processes : []).filter((proc) => processLinkIds(proc).includes(nodeId));
}

const countText = (count, what) => `${count} ${what}${count === 1 ? "" : "s"}`;

/**
 * Gives every program its one place. `byNode` says which program runs an open chat or a known helper, by the id of that
 * card, and how many others of the same kind that program runs. `others` are the programs without any of them.
 */
function placePrograms(state) {
  const chatsOfCalls = new Set();
  const busyChats = new Set();
  for (const call of state.calls.values()) {
    const key = resolveSessionKey(state, call);
    chatsOfCalls.add(key);
    if (!call.end) busyChats.add(key);
  }
  const isOpenChat = (key) => {
    const session = state.sessions.get(key);
    return busyChats.has(key) || (session ? session.status !== "closed" : chatsOfCalls.has(key));
  };
  const byNode = new Map();
  const others = [];
  for (const proc of state.processes) {
    const chats = proc.chats.filter(isOpenChat);
    const calls = proc.calls.filter((id) => state.calls.has(id));
    if (chats.length + calls.length === 0) others.push(proc);
    const running = calls.filter((id) => !state.calls.get(id).end);
    for (const [ids, nodeId, what] of [[chats, sessionNodeId, "chat"], [running, callNodeId, "helper"]]) {
      const shared = ids.length > 1 ? `+${countText(ids.length - 1, what)}` : "";
      for (const id of ids) if (!byNode.has(nodeId(id))) byNode.set(nodeId(id), { proc, shared });
    }
  }
  return { byNode, others };
}

/** The last line of a card: the program that runs it. A chat always names its app, a helper only while it runs. */
function runsIn(node, program) {
  if (program) {
    const { proc, shared } = program;
    const name = processDisplayName(proc);
    return {
      text: proc.pid ? `${name} · ${proc.pid}` : name,
      hint: `${processSourceLabel(proc.source)} · ${processPidLabel(proc.pid)}`,
      shared,
      source: proc.source,
      pid: proc.pid,
    };
  }
  if (node.kind !== "session") return null;
  return { text: node.session.title, hint: "", shared: "", source: node.status === "closed" ? null : "mcp", pid: null };
}

const SOURCE_ORDER = ["mcp", "foreign", "unknown"];

/**
 * The AI programs without an open chat or a helper of the hub, for the list in the sidebar. Before the first look at the
 * computer the hub cannot tell what a connected program runs, so those wait until then.
 */
export function otherPrograms(state) {
  const isLooking = state.processesState === "loading";
  const rows = placePrograms(state).others.filter((proc) => !(isLooking && proc.source === "mcp")).map((proc) => ({
    id: processNodeId(proc.id),
    name: processDisplayName(proc),
    harness: proc.harness,
    pid: proc.pid,
    source: proc.source,
    note: proc.chats.length > 0 ? "Open, no active chat" : "",
    hint: `${processSourceLabel(proc.source)} · ${processPidLabel(proc.pid)} · ${processDescription(proc)}`,
  }));
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return rows.sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source)
    || compare(a.name, b.name) || (a.pid ?? 0) - (b.pid ?? 0) || compare(a.id, b.id));
}

/** The same as applyMessage, but a choice that is still on its way to the hub stays: older settings must not undo it. */
export function applyHubMessage(state, message, isPending) {
  if (!message?.settings) return applyMessage(state, message);
  const pending = Object.entries(state.settings).filter(([key]) => isPending(key));
  const result = applyMessage(state, message);
  Object.assign(state.settings, Object.fromEntries(pending));
  return result;
}

/**
 * Serialized settings save queue.
 *
 * Only one POST is in flight at a time and queued saves are sent in the order they were requested,
 * so the server applies them in that same order. Each save gets a monotonically increasing local
 * revision. When a response returns, only values for keys whose revision is still the latest are
 * applied; a response for an older local choice never overwrites a newer one. `meta.latest` is true
 * only when no newer save was requested at all, which is when the server snapshot can be merged.
 */
export function createSettingsSaveQueue({ send, onApply, onReject } = {}) {
  if (typeof send !== "function") throw new TypeError("createSettingsSaveQueue needs a send function");
  let nextRevision = 0;
  let active = null;
  const waiting = [];
  const idleWaiters = [];
  const latestByKey = new Map();
  const latestEntryByKey = new Map();

  const isIdle = () => active === null && waiting.length === 0;
  const notifyIdle = () => {
    if (!isIdle()) return;
    while (idleWaiters.length > 0) idleWaiters.shift()();
  };

  const freshKeysOf = (entry) => entry.keys.filter((key) => latestByKey.get(key) === entry.revision);

  const releasePending = (entry) => {
    for (const key of entry.keys) {
      if (latestEntryByKey.get(key) === entry) latestEntryByKey.delete(key);
    }
  };

  const fail = (entry, message) => {
    const freshKeys = freshKeysOf(entry);
    const error = freshKeys.length > 0 ? message : null;
    if (error !== null && typeof onReject === "function") onReject(error, { keys: freshKeys, revision: entry.revision });
    return { ok: false, error, stale: freshKeys.length === 0, applied: [], latest: entry.revision === nextRevision };
  };

  async function run(entry) {
    active = entry;
    let result;
    try {
      const response = await send(entry.body, { revision: entry.revision, keys: entry.keys });
      const status = Number.isFinite(response?.status) ? response.status : 200;
      const ok = Boolean(response) && response.ok !== false && status >= 200 && status < 300;
      if (ok) {
        const data = isPlainObject(response.data) ? response.data : {};
        const freshKeys = freshKeysOf(entry);
        const values = {};
        for (const key of freshKeys) values[key] = entry.body[key];
        const latest = entry.revision === nextRevision;
        releasePending(entry);
        if (freshKeys.length > 0 && typeof onApply === "function") {
          onApply(values, { keys: freshKeys, latest, data, revision: entry.revision });
        }
        result = { ok: true, error: null, stale: freshKeys.length === 0, applied: freshKeys, latest, data };
      } else {
        const data = isPlainObject(response?.data) ? response.data : {};
        const detail = typeof data.error === "string" && data.error ? data.error : null;
        const message = detail ?? `${entry.errorPrefix} (HTTP ${status}).`;
        releasePending(entry);
        result = fail(entry, message);
      }
    } catch {
      releasePending(entry);
      result = fail(entry, entry.networkError);
    }
    active = null;
    entry.resolve(result);
    pump();
  }

  function pump() {
    if (active !== null) return;
    const next = waiting.shift();
    if (!next) {
      notifyIdle();
      return;
    }
    void run(next);
  }

  function save(body, options = {}) {
    if (!isPlainObject(body)) {
      return Promise.resolve({ ok: false, error: "Invalid settings payload.", stale: false, applied: [], latest: false });
    }
    const keys = Object.keys(body);
    if (keys.length === 0) {
      return Promise.resolve({ ok: true, error: null, stale: false, applied: [], latest: true });
    }
    const revision = ++nextRevision;
    const entry = {
      body: { ...body },
      keys,
      revision,
      errorPrefix: typeof options.errorPrefix === "string" ? options.errorPrefix : "Could not save setting",
      networkError: typeof options.networkError === "string" && options.networkError
        ? options.networkError
        : "Could not reach Harness Hub to save setting.",
      resolve: null,
    };
    for (const key of keys) {
      latestByKey.set(key, revision);
      latestEntryByKey.set(key, entry);
    }
    const promise = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    waiting.push(entry);
    pump();
    return promise;
  }

  function drain() {
    if (isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  return {
    save,
    drain,
    isPending: (key) => latestEntryByKey.has(key),
    /** The newest not-yet-settled local value for a key, or undefined when none is pending. */
    pendingValue: (key) => {
      const entry = latestEntryByKey.get(key);
      return entry ? entry.body[key] : undefined;
    },
    /** Latest local revision assigned to a key (0 when never saved). */
    revisionFor: (key) => latestByKey.get(key) ?? 0,
    pendingCount: () => waiting.length + (active ? 1 : 0),
  };
}

/**
 * Show settings at once and save them together. When saving fails, go back to what the hub has: not simply to the values
 * before, because those may have failed too, or another window may have changed them since.
 */
export function createSettingsSaver({ queue, state, onChange }) {
  return async function saveSettings(values) {
    Object.assign(state.settings, values);
    onChange();
    const saving = queue.save(values);
    const revisions = Object.keys(values).map((key) => [key, queue.revisionFor(key)]);
    const { ok, data } = await saving;
    if (ok) {
      // Also while a newer choice waits: the answer says what the hub has now.
      applyHubMessage(state, { ...data, type: "settings" }, queue.isPending);
    } else {
      // A value that was changed again since then is up to the newer save.
      const failed = revisions.filter(([key, revision]) => queue.revisionFor(key) === revision);
      mergeSettings(state.settings, Object.fromEntries(failed.map(([key]) => [key, state.hubSettings.settings[key]])));
    }
    onChange();
  };
}

/** The same for one setting. */
export function createChoiceSaver(parts) {
  const saveSettings = createSettingsSaver(parts);
  return (key, value) => saveSettings({ [key]: value });
}

export function callStatus(call) {
  if (!call || !call.end) return "working";
  return END_STATUSES.has(call.end.status) ? call.end.status : "done";
}

export function isCallRunning(call) {
  return Boolean(call && !call.end);
}

export function roleForCall(call) {
  const role = call?.info?.role;
  if (typeof role === "string" && ROLES.includes(role)) return role;
  return call?.info?.readOnly === false ? "implementor" : "reader";
}

export function accessLabel(readOnly) {
  if (readOnly === true) return "read only";
  if (readOnly === false) return "can edit";
  return "";
}

export function formatCallTitle(call) {
  const info = call?.info;
  if (!info) return "Helper";
  return info.title || info.agent || roleLabel(roleForCall(call));
}

export function countRunningHelpers(state) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (!call.end) count += 1;
  }
  return count;
}

export function countRunningForSession(state, sessionKey) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (!call.end && resolveSessionKey(state, call) === sessionKey) count += 1;
  }
  return count;
}

export function countTotalForSession(state, sessionKey) {
  let count = 0;
  for (const call of state.calls.values()) {
    if (resolveSessionKey(state, call) === sessionKey) count += 1;
  }
  return count;
}

const REVIEW_STATES = new Set(["done", "missing", "skipped"]);

function normalizeReview(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const key of ["audit", "debloat"]) if (Object.hasOwn(raw, key) && REVIEW_STATES.has(raw[key])) out[key] = raw[key];
  return Object.keys(out).length ? out : null;
}

/** "Audit done · debloat skipped" for a validated review, "" for null. */
export function reviewLabel(review) {
  const text = ["audit", "debloat"].filter((key) => review?.[key]).map((key) => `${key} ${review[key]}`).join(" · ");
  return text ? text[0].toUpperCase() + text.slice(1) : "";
}

function normalizeSessionPayload(raw) {
  if (!isPlainObject(raw) || typeof raw.key !== "string" || !raw.key) return null;
  const harness = typeof raw.harness === "string" && raw.harness ? raw.harness : "unknown";
  const status = SESSION_STATUSES.has(raw.status) ? raw.status : "idle";
  return {
    key: raw.key,
    harness,
    title: typeof raw.title === "string" && raw.title ? raw.title : harnessLabel(harness),
    model: typeof raw.model === "string" && raw.model ? raw.model : null,
    effort: typeof raw.effort === "string" && raw.effort ? raw.effort : null,
    folder: typeof raw.folder === "string" ? raw.folder : "",
    status,
    turn: Number.isFinite(raw.turn) && raw.turn >= 0 ? raw.turn : 0,
    turnAt: Number.isFinite(raw.turnAt) ? raw.turnAt : null,
    prompt: typeof raw.prompt === "string" && raw.prompt ? raw.prompt : null,
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    implicit: Boolean(raw.implicit),
    review: normalizeReview(raw.review),
  };
}

function normalizeUpdateStatus(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    available: Boolean(raw.available),
    currentVersion: typeof raw.currentVersion === "string" ? raw.currentVersion : "",
    latestVersion: typeof raw.latestVersion === "string" && raw.latestVersion ? raw.latestVersion : null,
    latestTag: typeof raw.latestTag === "string" && raw.latestTag ? raw.latestTag : null,
    releaseUrl: typeof raw.releaseUrl === "string" && raw.releaseUrl ? raw.releaseUrl : null,
    packaged: Boolean(raw.packaged),
    checkedAt: Number.isFinite(raw.checkedAt) ? raw.checkedAt : null,
    message: typeof raw.message === "string" ? raw.message : "",
    warning: typeof raw.warning === "string" && raw.warning ? raw.warning : null,
  };
}

function ensureCall(state, id) {
  let call = state.calls.get(id);
  if (call) return call;
  state.callSeq += 1;
  const now = Date.now();
  call = {
    id,
    order: state.callSeq,
    info: {
      caller: "",
      agent: "",
      title: "",
      model: null,
      effort: null,
      readOnly: null,
      folder: "",
      parent: null,
      panel: null,
      role: null,
      session: null,
      started: now,
      resumed: false,
      prompt: "",
    },
    doing: "",
    items: [],
    itemMap: new Map(),
    end: null,
    rev: 0,
    promptRev: 0,
    itemsRev: 0,
    endRev: 0,
  };
  state.calls.set(id, call);
  return call;
}

function mergeCallInfo(call, info) {
  if (!isPlainObject(info)) return false;
  let changed = false;

  const setString = (key) => {
    if (!Object.hasOwn(info, key) || typeof info[key] !== "string") return;
    if (call.info[key] !== info[key]) {
      call.info[key] = info[key];
      changed = true;
      if (key === "prompt") call.promptRev += 1;
    }
  };

  const setNullableString = (key) => {
    if (!Object.hasOwn(info, key) || info[key] === undefined) return;
    if (info[key] !== null && typeof info[key] !== "string") return;
    if (call.info[key] !== info[key]) {
      call.info[key] = info[key];
      changed = true;
    }
  };

  setString("caller");
  setString("agent");
  setString("title");
  setString("folder");
  setString("prompt");

  setNullableString("model");
  setNullableString("effort");
  setNullableString("parent");
  setNullableString("panel");
  setNullableString("session");

  if (Object.hasOwn(info, "role")) {
    if (info.role === null || ROLES.includes(info.role)) {
      if (call.info.role !== info.role) {
        call.info.role = info.role;
        changed = true;
      }
    }
  }

  if (typeof info.readOnly === "boolean" && call.info.readOnly !== info.readOnly) {
    call.info.readOnly = info.readOnly;
    changed = true;
  }
  if (typeof info.resumed === "boolean" && call.info.resumed !== info.resumed) {
    call.info.resumed = info.resumed;
    changed = true;
  }
  if (typeof info.started === "number" && Number.isFinite(info.started) && call.info.started !== info.started) {
    call.info.started = info.started;
    changed = true;
  }
  return changed;
}

function applyItemOps(call, ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  let changed = false;
  for (const op of ops) {
    if (!isPlainObject(op) || typeof op.key !== "string" || !op.key) continue;
    const existing = call.itemMap.get(op.key);
    if (!existing) {
      const kind = ITEM_KINDS.has(op.kind) ? op.kind : undefined;
      if (!kind) continue;
      const item = {
        key: op.key,
        kind,
        text: typeof op.text === "string" ? op.text : "",
        state: ITEM_STATES.has(op.state) ? op.state : undefined,
        detail: typeof op.detail === "string" ? op.detail : "",
        rev: 1,
      };
      call.items.push(item);
      call.itemMap.set(item.key, item);
      if (call.items.length > MAX_ITEMS) {
        const dropped = call.items.splice(0, call.items.length - MAX_ITEMS);
        for (const old of dropped) call.itemMap.delete(old.key);
      }
      changed = true;
    } else {
      let itemChanged = false;
      if (ITEM_KINDS.has(op.kind) && existing.kind !== op.kind) {
        existing.kind = op.kind;
        itemChanged = true;
      }
      if (typeof op.text === "string") {
        const nextText = op.append === true ? (existing.text ?? "") + op.text : op.text;
        if (nextText !== existing.text) {
          existing.text = nextText;
          itemChanged = true;
        }
      }
      if (ITEM_STATES.has(op.state) && existing.state !== op.state) {
        existing.state = op.state;
        itemChanged = true;
      }
      if (typeof op.detail === "string" && existing.detail !== op.detail) {
        existing.detail = op.detail;
        itemChanged = true;
      }
      if (itemChanged) {
        existing.rev += 1;
        changed = true;
      }
    }
  }
  if (changed) call.itemsRev += 1;
  return changed;
}

export function applyChange(state, change) {
  if (!isPlainObject(change) || typeof change.id !== "string" || !change.id) {
    return { changed: false, kind: "change" };
  }
  const existed = state.calls.has(change.id);
  const call = ensureCall(state, change.id);
  let changed = !existed;

  if (change.reset === true) {
    call.items = [];
    call.itemMap.clear();
    call.end = null;
    call.doing = "";
    call.itemsRev += 1;
    call.endRev += 1;
    changed = true;
  }

  if (change.info && mergeCallInfo(call, change.info)) {
    changed = true;
  }

  if (typeof change.doing === "string" && call.doing !== change.doing) {
    call.doing = change.doing;
    changed = true;
  }

  if (applyItemOps(call, change.items)) {
    changed = true;
  }

  if (isPlainObject(change.end) && END_STATUSES.has(change.end.status)) {
    const nextEnd = {
      status: change.end.status,
      at: Number.isFinite(change.end.at) ? change.end.at : Date.now(),
      answer: typeof change.end.answer === "string" ? change.end.answer : "",
      error: typeof change.end.error === "string" ? change.end.error : "",
    };
    call.end = nextEnd;
    call.endRev += 1;
    call.itemsRev += 1;
    changed = true;
  }

  if (changed) call.rev += 1;
  return { changed, kind: "change", id: call.id };
}

export function applyMessage(state, msg, nowMs = Date.now()) {
  if (!isPlainObject(msg) || typeof msg.type !== "string") {
    return { changed: false, kind: "ignored" };
  }
  state.lastEventAt = nowMs;

  switch (msg.type) {
    case "hello": {
      state.hello = {
        v: Number.isFinite(msg.v) ? msg.v : 2,
        version: typeof msg.version === "string" ? msg.version : "",
        platform: typeof msg.platform === "string" ? msg.platform : "",
        canPin: Boolean(msg.canPin),
      };
      if (Object.hasOwn(msg, "update")) {
        state.update = normalizeUpdateStatus(msg.update);
      }
      state.hubSettings = { rev: 0, settings: {} }; // a hub that restarted counts from 0 again
      takeHubSettings(state, msg);
      // Every chat and call follows: what is not sent again after a reconnect no longer exists.
      state.sessions.clear();
      state.calls.clear();
      // The server sends a fresh processes snapshot after harnesses on every connect.
      state.processes = [];
      state.processesState = "loading";
      return { changed: true, kind: "hello" };
    }
    case "update": {
      const next = normalizeUpdateStatus(msg.update);
      const changed = JSON.stringify(next) !== JSON.stringify(state.update);
      state.update = next;
      return { changed, kind: "update" };
    }
    case "agentApps": {
      const text = typeof msg.text === "string" ? msg.text : "";
      const changed = text !== state.agentApps;
      state.agentApps = text;
      return { changed, kind: "update" };
    }
    case "harnesses": {
      if (msg.open === null) {
        state.openHarnesses = null;
      } else if (Array.isArray(msg.open)) {
        state.openHarnesses = msg.open.filter((h) => typeof h === "string" && h);
      } else {
        return { changed: false, kind: "harnesses" };
      }
      return { changed: true, kind: "harnesses" };
    }
    case "processes": {
      if (!PROCESS_STATES.has(msg.state) || !Array.isArray(msg.processes)) {
        return { changed: false, kind: "processes" };
      }
      const processes = msg.state === "ready" || msg.state === "loading"
        ? normalizeProcessList(msg.processes)
        : [];
      const processesState = msg.state === "ready" && processes.length === 0 ? "empty" : msg.state;
      const changed = processesState !== state.processesState
        || JSON.stringify(processes) !== JSON.stringify(state.processes);
      if (!changed) return { changed: false, kind: "processes" };
      state.processesState = processesState;
      state.processes = processes;
      return { changed: true, kind: "processes" };
    }
    case "session": {
      const session = normalizeSessionPayload(msg.session);
      if (!session) return { changed: false, kind: "session" };
      state.sessions.set(session.key, session);
      return { changed: true, kind: "session", key: session.key };
    }
    case "session-gone": {
      if (typeof msg.key !== "string" || !msg.key) return { changed: false, kind: "session-gone" };
      const deleted = state.sessions.delete(msg.key);
      return { changed: deleted, kind: "session-gone", key: msg.key };
    }
    case "change":
      return applyChange(state, msg.change);
    case "drop": {
      if (!Array.isArray(msg.ids)) return { changed: false, kind: "drop" };
      let dropped = false;
      const ids = [];
      for (const id of msg.ids) {
        if (typeof id === "string" && state.calls.delete(id)) {
          dropped = true;
          ids.push(id);
        }
      }
      return { changed: dropped, kind: "drop", ids };
    }
    case "settings": {
      return { changed: takeHubSettings(state, msg), kind: "settings" };
    }
    case "pipeline": {
      if (!Array.isArray(msg.runs)) return { changed: false, kind: "pipeline" };
      const runs = msg.runs.filter((run) => isPlainObject(run) && typeof run.id === "string" && run.id);
      const changed = JSON.stringify(runs) !== JSON.stringify(state.pipeline.runs);
      state.pipeline.runs = runs;
      if (state.pipeline.activeRunId && !runs.some((run) => pipelineRunKey(run) === state.pipeline.activeRunId)) {
        state.pipeline.activeRunId = null;
      }
      return { changed, kind: "pipeline" };
    }
    case "synced":
      return { changed: true, kind: "synced" };
    case "ping":
      return { changed: false, kind: "ping" };
    case "close":
      state.closed = true;
      return { changed: true, kind: "close" };
    default:
      return { changed: false, kind: "ignored" };
  }
}

/** Safe parent id inside state.calls that cannot participate in a cycle. */
export function safeParentId(calls, call) {
  const direct = call?.info?.parent;
  if (!direct || typeof direct !== "string" || direct === call.id) return null;
  if (!calls.has(direct)) return null;
  const seen = new Set([call.id]);
  let cursor = calls.get(direct);
  while (cursor) {
    if (seen.has(cursor.id)) return null;
    seen.add(cursor.id);
    const next = cursor.info?.parent;
    cursor = next && typeof next === "string" ? calls.get(next) : null;
  }
  return direct;
}

/** Resolve which session key a call belongs to, walking safe ancestors first. */
export function resolveSessionKey(state, call) {
  if (!call) return ORPHAN_SESSION_PREFIX + "unknown";
  if (call.info.session) return call.info.session;
  const seen = new Set([call.id]);
  let parentId = call.info.parent;
  while (parentId && typeof parentId === "string" && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = state.calls.get(parentId);
    if (!parent) break;
    if (parent.info.session) return parent.info.session;
    parentId = parent.info.parent;
  }
  const caller = call.info.caller || "unknown";
  return ORPHAN_SESSION_PREFIX + caller;
}

export function sessionNodeId(sessionKey) {
  return `session:${sessionKey}`;
}

export function callNodeId(callId) {
  return `call:${callId}`;
}

function isCallInFilter(call, session, showMode) {
  if (showMode === "all") return true;
  if (!call.end) return true;
  if (showMode === "active") return false;
  // "task": helpers started since the chat's last prompt plus all running ones.
  if (!session || !Number.isFinite(session.turnAt)) return true;
  const started = Number.isFinite(call.info.started) ? call.info.started : 0;
  return started >= session.turnAt;
}

export function effectiveSessionStatus(session, callsForSession) {
  if (callsForSession.some((c) => !c.end)) return "working";
  if (session.status === "closed") return "closed";
  if (session.status === "working") return "working";
  return "idle";
}

/** What a chat is about: the first line of its last prompt, else its folder, else its app. */
export function chatTitle(session) {
  const line = /\S.{0,400}/u.exec(session.prompt ?? "")?.[0] ?? "";
  const letters = Array.from(line.replace(CONTROL_TEXT_PATTERN, " ").replace(/\s+/g, " ").trim());
  if (letters.length > CHAT_TITLE_MAX) return `${letters.slice(0, CHAT_TITLE_MAX - 1).join("").trimEnd()}…`;
  return letters.join("") || folderShort(session.folder) || harnessLabel(session.harness);
}

export function buildSessionNode(session, callsForSession) {
  const runningCount = callsForSession.filter((c) => !c.end).length;
  const status = effectiveSessionStatus(session, callsForSession);
  const stepText = runningCount > 0
    ? `${runningCount} ${runningCount === 1 ? "helper" : "helpers"} running`
    : status === "working"
      ? "Working on prompt"
      : status === "closed"
        ? "Chat closed"
        : "Waiting for prompt";
  const title = chatTitle(session);
  const folder = folderShort(session.folder);

  return {
    id: sessionNodeId(session.key),
    kind: "session",
    sessionKey: session.key,
    parentId: null,
    role: "architect",
    title,
    subtitle: folder === title ? "" : folder,
    model: session.model || "",
    effort: session.effort || "",
    access: "",
    folder,
    folderFull: session.folder || "",
    ownFolder: "",
    doing: stepText,
    prompt: session.prompt || "",
    steps: session.turn > 0 ? session.turn : 0,
    stepsLabel: session.turn === 1 ? "1 task" : `${session.turn} tasks`,
    reviewLabel: reviewLabel(session.review),
    startedAt: session.turnAt || session.startedAt || 0,
    endedAt: status === "working" ? null : session.updatedAt || null,
    status,
    statusText: statusLabel(status),
    running: status === "working",
    order: session.startedAt || 0,
    runsIn: null,
    session,
  };
}

/** `ownFolder` is set when the helper works in another folder than its chat. */
export function buildCallNode(call, parentNodeId, session) {
  const status = callStatus(call);
  const role = roleForCall(call);
  const running = !call.end;
  const stepCount = call.items.length;
  let doing = call.doing;
  if (!doing) {
    if (running) {
      doing = "Working…";
    } else if (call.end?.error) {
      doing = call.end.error.split("\n")[0];
    } else {
      doing = statusLabel(status);
    }
  }
  const folder = folderShort(call.info.folder);
  return {
    id: callNodeId(call.id),
    kind: "call",
    callId: call.id,
    sessionKey: session.key,
    parentId: parentNodeId,
    role,
    title: formatCallTitle(call),
    subtitle: call.info.panel ? "panel" : "",
    model: call.info.model || "",
    effort: call.info.effort || "",
    access: accessLabel(call.info.readOnly),
    folder,
    folderFull: call.info.folder || "",
    ownFolder: folder === folderShort(session.folder) ? "" : folder,
    doing,
    prompt: call.info.prompt || "",
    steps: stepCount,
    stepsLabel: stepCount === 1 ? "1 step" : `${stepCount} steps`,
    startedAt: call.info.started || 0,
    endedAt: call.end?.at ?? null,
    status,
    statusText: statusLabel(status),
    running,
    order: call.order,
    runsIn: null,
    call,
  };
}

/** `pinnedIds` are cards that stay whatever the filter says. */
export function getVisibleTrees(state, showMode = state.settings.show, pinnedIds = null) {
  const sessionList = Array.from(state.sessions.values());
  const sessionMap = new Map(sessionList.map((s) => [s.key, s]));
  const callsBySession = new Map();

  for (const call of state.calls.values()) {
    const key = resolveSessionKey(state, call);
    let list = callsBySession.get(key);
    if (!list) {
      list = [];
      callsBySession.set(key, list);
    }
    list.push(call);
    if (!sessionMap.has(key)) {
      const isOrphan = key.startsWith(ORPHAN_SESSION_PREFIX);
      const harness = isOrphan ? key.slice(ORPHAN_SESSION_PREFIX.length) : (call.info.caller || "unknown");
      const synthetic = {
        key,
        harness,
        title: harnessLabel(harness),
        model: null,
        effort: null,
        folder: call.info.folder || "",
        status: "idle",
        turn: 0,
        turnAt: null,
        prompt: null,
        startedAt: call.info.started || Date.now(),
        updatedAt: call.info.started || Date.now(),
        implicit: true,
        synthetic: true,
      };
      sessionMap.set(key, synthetic);
      sessionList.push(synthetic);
    }
  }

  // Oldest first whatever the status, so trees and list entries never swap places.
  sessionList.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || a.key.localeCompare(b.key));

  const trees = [];
  for (const session of sessionList) {
    const allCalls = (callsBySession.get(session.key) ?? []).slice().sort((a, b) => a.order - b.order);
    const keepIds = new Set();
    for (const call of allCalls) {
      if (isCallInFilter(call, session, showMode) || pinnedIds?.has(callNodeId(call.id))) {
        keepIds.add(call.id);
        // Keep visible ancestors so nested helpers never dangle.
        let pId = safeParentId(state.calls, call);
        const guard = new Set([call.id]);
        while (pId && !guard.has(pId)) {
          guard.add(pId);
          keepIds.add(pId);
          const parentCall = state.calls.get(pId);
          if (!parentCall || resolveSessionKey(state, parentCall) !== session.key) break;
          pId = safeParentId(state.calls, parentCall);
        }
      }
    }

    const rootNode = buildSessionNode(session, allCalls);
    const nodes = [rootNode];
    const visibleCalls = allCalls.filter((c) => keepIds.has(c.id));
    const visibleSet = new Set(visibleCalls.map((c) => c.id));

    for (const call of visibleCalls) {
      const parentId = safeParentId(state.calls, call);
      const parentInTree = parentId && visibleSet.has(parentId) && resolveSessionKey(state, state.calls.get(parentId)) === session.key;
      const parentNodeId = parentInTree ? callNodeId(parentId) : rootNode.id;
      nodes.push(buildCallNode(call, parentNodeId, session));
    }

    trees.push({
      key: session.key,
      session,
      rootId: rootNode.id,
      nodes,
    });
  }

  return trees;
}

/** What the canvas draws: the visible trees without closed and folded cards, each card with the program that runs it. */
export function getCanvasTrees(state, showMode = state.settings.show, collapsedIds = null, marks = null) {
  const visible = hideClosedCards(getVisibleTrees(state, showMode, marks?.pinned), marks?.closed);
  const { byNode } = placePrograms(state);
  const appsWithClosedChats = new Set(state.processes.flatMap((proc) => proc.chats).map(sessionNodeId));
  return filterTreesWithCollapse(visible, collapsedIds).map((tree) => ({
    ...tree,
    nodes: tree.nodes.map((node) => {
      const isAppOpen = node.status === "closed" && appsWithClosedChats.has(node.id);
      return {
        ...node,
        runsIn: runsIn(node, byNode.get(node.id)),
        doing: isAppOpen ? "Chat closed · app still open" : node.doing,
      };
    }),
  }));
}

/** Keeps the marks of the right-click menu in step with the chats and helpers that exist. */
export function syncCardMarks(state, marks) {
  if (hasCardMarks(marks)) refreshCardMarks(marks, getVisibleTrees(state, "all").flatMap((tree) => tree.nodes));
}

export function getSessionHelpers(state, sessionKey) {
  const list = [];
  for (const call of state.calls.values()) {
    if (resolveSessionKey(state, call) === sessionKey) list.push(call);
  }
  return list.sort((a, b) => {
    const aRun = !a.end ? 1 : 0;
    const bRun = !b.end ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    return b.order - a.order;
  });
}

export function getChildCalls(state, callId) {
  const list = [];
  for (const call of state.calls.values()) {
    if (safeParentId(state.calls, call) === callId) list.push(call);
  }
  return list.sort((a, b) => a.order - b.order);
}

export function listChats(state) {
  const trees = getVisibleTrees(state, "all");
  return trees.map((tree) => {
    const allCalls = getSessionHelpers(state, tree.key);
    const running = allCalls.filter((c) => !c.end).length;
    return {
      key: tree.key,
      harness: tree.session.harness,
      harnessName: harnessLabel(tree.session.harness),
      folder: folderShort(tree.session.folder) || "No folder",
      folderFull: tree.session.folder || "",
      status: effectiveSessionStatus(tree.session, allCalls),
      statusText: statusLabel(effectiveSessionStatus(tree.session, allCalls)),
      running,
      total: allCalls.length,
      implicit: Boolean(tree.session.implicit),
    };
  });
}

export function hasHiddenLastText(call) {
  if (!call?.end?.answer || call.items.length === 0) return false;
  const last = call.items[call.items.length - 1];
  if (last.kind !== "text") return false;
  const a = last.text.trim();
  const b = call.end.answer.trim();
  return Boolean(a && a === b);
}

/** A chat may work in a folder of that name. */
export const isPanelMember = (node) => node.kind !== "session" && node.subtitle === "panel";

/** Whether a canvas node matches the live search and role/status filters. */
export function matchesNodeFilter(node, { query = "", roleFilter = "all", statusFilter = "all" } = {}) {
  if (!isPlainObject(node)) return false;
  const text = typeof query === "string" ? query.trim().toLowerCase() : "";
  const roleWant = typeof roleFilter === "string" && roleFilter ? roleFilter.toLowerCase() : "all";
  const statusWant = typeof statusFilter === "string" && statusFilter ? statusFilter.toLowerCase() : "all";
  const role = typeof node.role === "string" ? node.role.toLowerCase() : "";
  const status = typeof node.status === "string" ? node.status.toLowerCase() : "";

  if (roleWant !== "all") {
    if (roleWant === "panel") {
      if (!isPanelMember(node)) return false;
    } else if (role !== roleWant) {
      return false;
    }
  }

  if (statusWant !== "all") {
    const running = Boolean(node.running) || status === "working" || status === "running";
    const failed = status === "failed" || status === "timeout";
    if (statusWant === "running" && !running) return false;
    if (statusWant === "failed" && !failed) return false;
    if (statusWant === "done" && status !== "done") return false;
    if (!["running", "failed", "done"].includes(statusWant)) return false;
  }

  if (!text) return true;
  const haystack = [
    node.title,
    node.subtitle,
    node.role,
    roleLabel(node.role),
    node.model,
    node.effort,
    node.folder,
    node.doing,
    node.statusText,
    node.prompt,
    node.runsIn?.text,
    node.runsIn?.hint,
    node.status,
  ]
    .filter((value) => typeof value === "string" && value)
    .join("\n")
    .toLowerCase();
  return haystack.includes(text);
}

/**
 * Drop the descendants of every collapsed node so the layout only places visible boxes.
 * A collapsed node is annotated with `hiddenChildrenCount` (and `collapsed: true`) for its +N badge.
 */
export function filterTreesWithCollapse(trees, collapsedIds) {
  if (!Array.isArray(trees)) return [];
  const collapsed = collapsedIds instanceof Set
    ? collapsedIds
    : new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
  return trees.map((tree) => {
    const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
    if (collapsed.size === 0 || nodes.length === 0) return { ...tree, nodes };

    const byId = new Map();
    const children = new Map();
    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      byId.set(node.id, node);
      children.set(node.id, []);
    }
    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      if (node.parentId && byId.has(node.parentId) && node.parentId !== node.id) {
        children.get(node.parentId).push(node.id);
      }
    }

    const hidden = new Set();
    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      const seen = new Set([node.id]);
      let parentId = node.parentId;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        if (collapsed.has(parentId)) {
          hidden.add(node.id);
          break;
        }
        parentId = byId.get(parentId)?.parentId ?? null;
      }
    }

    const descendantCount = (id) => {
      let count = 0;
      const seen = new Set([id]);
      const stack = [...(children.get(id) ?? [])];
      while (stack.length > 0) {
        const childId = stack.pop();
        if (!childId || seen.has(childId)) continue;
        seen.add(childId);
        count += 1;
        for (const grandChild of children.get(childId) ?? []) stack.push(grandChild);
      }
      return count;
    };

    const nextNodes = [];
    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      if (hidden.has(node.id)) continue;
      if (collapsed.has(node.id)) {
        nextNodes.push({ ...node, collapsed: true, hiddenChildrenCount: descendantCount(node.id) });
      } else {
        nextNodes.push(node);
      }
    }
    return { ...tree, nodes: nextNodes };
  });
}

/** Counters for the live canvas HUD. */
export function collectCanvasStats(trees) {
  const stats = { total: 0, running: 0, done: 0, failed: 0, panels: 0 };
  if (!Array.isArray(trees)) return stats;
  const panelGroups = new Set();
  for (const tree of trees) {
    for (const node of tree?.nodes ?? []) {
      if (!isPlainObject(node)) continue;
      stats.total += 1;
      const status = typeof node.status === "string" ? node.status : "";
      if (node.running || status === "working" || status === "running") stats.running += 1;
      if (status === "done") stats.done += 1;
      if (status === "failed" || status === "timeout") stats.failed += 1;
      if (isPanelMember(node)) panelGroups.add(node.call?.info?.panel || node.panel || node.id);
    }
  }
  stats.panels = panelGroups.size;
  return stats;
}

/**
 * Ordered siblings for Inspector prev/next stepping. Panel members stay inside their panel;
 * other calls stay with their parent (or at the top level of the same session).
 */
export function getSiblingCallIds(state, callId) {
  const call = state?.calls?.get(callId);
  if (!call) return [];
  const panel = call.info?.panel;
  const list = [];
  if (typeof panel === "string" && panel) {
    for (const other of state.calls.values()) {
      if (other.info?.panel === panel) list.push(other);
    }
  } else {
    const sessionKey = resolveSessionKey(state, call);
    const parentId = safeParentId(state.calls, call);
    for (const other of state.calls.values()) {
      if (resolveSessionKey(state, other) !== sessionKey) continue;
      const otherParent = safeParentId(state.calls, other);
      if (parentId === null ? otherParent !== null : otherParent !== parentId) continue;
      list.push(other);
    }
  }
  list.sort((a, b) => a.order - b.order);
  return list.map((other) => other.id);
}
