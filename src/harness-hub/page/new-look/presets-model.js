// What the Presets & Pipeline page of the new look says, as plain data: who is on each team, who does what with which
// model, and how far a run is. The native window has the same rules in rust/crates/harness-hub-ui/src/new_look/presets/,
// compared through rust/fixtures/presets.json.
import {
  formatRoleOverrideLabel,
  normalizeRoleOverride,
  OPERATION_PRESETS,
  presetDefaultRoleLabel,
  resolvePipelineStages,
  ROLE_OVERRIDE_SETTINGS,
} from "../model.js";
import {
  agentTitleMap,
  groupModelOptions,
  modelOptionText,
  normalizeModelOptions,
  overrideBaseKey,
  overrideFromOption,
  resolveBillboard,
} from "../views.js";
import { providerForModel } from "./provider-icons.js";

export const PRESET_TEXTS = Object.freeze([
  { id: null, name: "None", text: "You choose helpers for each task yourself." },
  { id: "low", name: "Low", text: "For a small, focused change." },
  { id: "medium", name: "Medium", text: "For everyday feature work." },
  { id: "high", name: "High", text: "For big or risky work. Four reviewers judge it without seeing each other." },
]);

/** The roles of all teams in the order of their work. `models` are the settings that say who does it. */
const TEAM_ROLES = Object.freeze([
  { role: "architect", badge: "architect", name: "Architect", job: "Plans the task and checks the result", models: [["presetArchitect", "Architect"]] },
  { role: "orchestrator", badge: "orchestrator", name: "Orchestrator", job: "Leads the run from the plan to the push", models: [["presetOrchestrator", "Orchestrator"]] },
  { role: "reader", badge: "reader", name: "Reader", job: "Looks things up, changes nothing", models: [["presetReader", "Reader"]] },
  { role: "implementor", badge: "implementor", name: "Implementor", job: "Builds the parts, side by side", models: [["presetWorker", "Implementor"]] },
  { role: "compiler", badge: "compiler", name: "Compiler", job: "Compares the reports with the real changes", models: [["presetCompiler", "Compiler"]] },
  {
    role: "reviewers",
    badge: "auditor",
    name: "Reviewers",
    job: "Judge the changes without seeing each other",
    models: [
      ["presetBillboardGlm", "Reviewer 1"],
      ["presetBillboardQwen", "Reviewer 2"],
      ["presetBillboardOpus", "Reviewer 3"],
      ["presetBillboardNeon", "Reviewer 4"],
    ],
  },
  { role: "judge", badge: "judge", name: "Final Judge", job: "Weighs the reviews and decides what gets fixed", models: [["presetAuditor", "Final Judge"]] },
  { role: "auditor", badge: "auditor", name: "Auditor", job: "Checks the changes for mistakes", models: [["presetAuditor", "Auditor"]] },
  { role: "test-writer", badge: "test-writer", name: "Test Writer", job: "Adds missing tests", models: [["presetTestWriter", "Test Writer"]] },
  { role: "debloater", badge: "debloater", name: "Debloater", job: "Finds what can be simpler", models: [["presetDebloater", "Debloater"]] },
]);

const ROSTER_ROLES = Object.freeze({
  Architect: "architect",
  "Architect (Planner)": "architect",
  Orchestrator: "orchestrator",
  Reader: "reader",
  Implementor: "implementor",
  Implementation: "implementor",
  "Compiler / Gate": "compiler",
  "Blind Billboard": "reviewers",
  "Final Judge": "judge",
  Auditor: "auditor",
  Debloater: "debloater",
});

/** The settings whose helpers may edit files. The others choose from the models for reading and reviewing. */
const WORKER_MODELS = new Set(["presetWorker", "presetOrchestrator", "presetTestWriter", "presetDebloater"]);

/** The team of a preset: [{ role, badge, name, count }]. Without a preset it's only your own agent. */
export function presetTeam(presetId) {
  const counts = new Map((OPERATION_PRESETS[presetId]?.roster ?? [{ role: "Architect", count: 1 }])
    .map((row) => [ROSTER_ROLES[row.role], row.count]));
  return TEAM_ROLES.filter(({ role }) => counts.has(role))
    .map(({ role, badge, name }) => ({ role, badge, name, count: counts.get(role) }));
}

/** "Architect, Reader, up to 6 Implementors", for screen readers. */
export function teamSentence(team) {
  return team.map(({ role, name, count }) => {
    if (role === "implementor") return `up to ${count} ${name}s`;
    return role === "reviewers" ? `${count} ${name}` : name;
  }).join(", ");
}

/**
 * The table below the cards. `rows` are the roles of the preset with how many there are, and `others` those that only
 * other presets have, so that every model can be chosen without changing the preset.
 */
export function teamTable(presetId) {
  const counts = new Map(presetTeam(presetId).map(({ role, count }) => [role, count]));
  const toRow = ({ role, badge, name, job, models }) => {
    let count = String(counts.get(role) ?? "");
    if (role === "implementor") count = `up to ${count}`;
    if (role === "test-writer") count = "if needed";
    return { role, badge, name, job, count, models };
  };
  const isHere = ({ role }) => Boolean(presetId) && (counts.has(role) || role === "test-writer");
  const rows = TEAM_ROLES.filter(isHere).map(toRow);
  const taken = new Set(rows.flatMap((row) => row.models.map(([key]) => key)));
  const others = [];
  for (const { role, badge, name, job, models } of [...TEAM_ROLES].reverse()) { // the auditor before the judge, who has the same setting
    if (models.some(([key]) => taken.has(key))) continue;
    for (const [key] of models) taken.add(key);
    others.unshift({ role, badge, name, job, models });
  }
  return { rows, others };
}

const PRESET_NAMES = Object.freeze(Object.fromEntries(PRESET_TEXTS.map(({ id, name }) => [id ?? "", name])));

export function tableTitles(presetId) {
  if (!presetId) return { title: "Who does what", others: "Models for Low, Medium and High" };
  return {
    title: `Who does what in ${PRESET_NAMES[presetId]}`,
    others: presetId === "high" ? "Only in Low and Medium" : "Only in High",
  };
}

/** The model that does it when nothing else is chosen. */
export function defaultModel(presetId, key) {
  if (key === "presetTestWriter") return "Same as Implementor";
  const label = presetDefaultRoleLabel(presetId ?? "medium", key);
  if (!presetId && label !== presetDefaultRoleLabel("high", key)) return "Depends on the preset";
  return label === "User's harness" ? "Your own agent" : label;
}

const savedModel = (settings, key) => normalizeRoleOverride(settings[key] ?? null) ?? null;
const withoutEffort = ({ effort, ...model }) => model;

export const changedCount = (settings, keys) => keys.filter((key) => savedModel(settings, key)).length;

export const CUSTOM_AGENTS = Object.freeze([
  { id: "deepseek", label: "DeepSeek" },
  { id: "claude", label: "Claude" },
  { id: "gemini", label: "Gemini" },
  { id: "codex", label: "Codex" },
  { id: "qwen", label: "Qwen" },
  { id: "glm", label: "GLM" },
  { id: "antigravity", label: "Antigravity" },
]);

export const CUSTOM_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

const VALID_CUSTOM_AGENTS = new Set(CUSTOM_AGENTS.map(({ id }) => id));

/** Infer which Agent Hub agent should run a typed model ID when the user has not picked one explicitly. */
export function inferAgentForModel(modelId, fallbackAgent = "deepseek") {
  const cleanFallback = VALID_CUSTOM_AGENTS.has(fallbackAgent) ? fallbackAgent : "deepseek";
  const text = typeof modelId === "string" ? modelId.trim() : "";
  if (!text) return cleanFallback;
  const family = providerForModel({ model: text });
  if (family === "claude") return "claude";
  if (family === "deepseek") return "deepseek";
  if (family === "gemini") return "gemini";
  if (family === "openai") return "codex";
  if (family === "qwen") return "qwen";
  if (family === "glm") return "glm";
  if (family === "antigravity") return "antigravity";
  return cleanFallback;
}

/**
 * Parse and validate a typed custom model entry. Accepts either a model ID (`claude-opus-4-6`)
 * or `agent:model` (`codex:gpt-5.4`). Returns `{ ok: true, override }` or `{ ok: false, error }`.
 */
export function buildCustomModelOverride(rawInput, selectedAgent = "", fallbackAgent = "deepseek", existingEffort = "") {
  const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";
  if (!trimmed) return { ok: false, error: "Type a model name." };
  if (/\s/.test(trimmed)) return { ok: false, error: "Model names cannot contain spaces." };
  if (trimmed.length > 140) return { ok: false, error: "Model name is too long." };

  let agent = typeof selectedAgent === "string" ? selectedAgent.trim().toLowerCase() : "";
  let model = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon).toLowerCase();
    const rest = trimmed.slice(colon + 1);
    if (VALID_CUSTOM_AGENTS.has(prefix) && rest) {
      agent = prefix;
      model = rest;
    }
  }
  if (!agent) agent = inferAgentForModel(model, fallbackAgent);
  const candidate = { agent, model };
  if (typeof existingEffort === "string" && existingEffort.trim()) candidate.effort = existingEffort.trim();
  const normalized = normalizeRoleOverride(candidate);
  if (!normalized) return { ok: false, error: "Enter a valid model ID (no spaces or control characters, up to 120 chars)." };
  return { ok: true, override: normalized };
}

/** Case-insensitive search over model groups by option text, model ID, agent or group title. */
export function filterModelGroups(groups, query) {
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!needle) return groups;
  const out = [];
  for (const group of groups) {
    const groupHit = group.label.toLowerCase().includes(needle);
    const options = groupHit
      ? group.options
      : group.options.filter((option) => (
        option.text.toLowerCase().includes(needle)
        || option.value.toLowerCase().includes(needle)
        || (typeof option.model === "string" && option.model.toLowerCase().includes(needle))
        || (typeof option.agent === "string" && option.agent.toLowerCase().includes(needle))
        || (typeof option.provider === "string" && option.provider.toLowerCase().includes(needle))
      ));
    if (options.length > 0) out.push({ ...group, options });
  }
  return out;
}

/** The brand icon ID for a role's current model (saved override or preset default). */
export function providerForChoice(presetId, key, settings, catalog) {
  const saved = savedModel(settings, key);
  if (saved) {
    const found = poolFor(catalog, key).options.find((option) => option.key === overrideBaseKey(saved));
    return providerForModel(found ?? saved);
  }
  return providerForModel({ label: defaultModel(presetId, key) });
}

/** The default agent ID to pre-select when typing a custom model for a role. */
export function defaultAgentForRole(presetId, key, settings) {
  const saved = savedModel(settings, key);
  if (saved?.agent && VALID_CUSTOM_AGENTS.has(saved.agent)) return saved.agent;
  return inferAgentForModel(defaultModel(presetId, key), "deepseek");
}

/** Portable JSON text for the current preset: labels are local-only and unset roles are left out. */
export function portablePresetJson(settings = {}) {
  const roles = {};
  for (const key of ROLE_OVERRIDE_SETTINGS) {
    const saved = savedModel(settings, key);
    if (!saved) continue;
    const { label, ...rest } = saved;
    roles[key] = rest;
  }
  return JSON.stringify({ version: 1, preset: settings?.preset ?? null, roles }, null, 2);
}

/** The models that the hub found, in the form in which they can be offered. Doing it once serves all twelve lists. */
export function modelCatalog(models) {
  const titles = agentTitleMap(models);
  const pool = (list) => {
    const options = normalizeModelOptions(list);
    const groups = groupModelOptions(options).map(({ agent, options: own }) => {
      const title = titles[agent] ?? agent;
      const withoutTitle = (text) => (text.startsWith(`${title} — `) ? text.slice(title.length + 3) : text); // the group has it
      return {
        agent,
        label: title,
        options: own.map((option) => ({
          value: option.key,
          text: withoutTitle(modelOptionText(option)),
          agent: option.agent,
          model: option.model ?? "",
          provider: providerForModel(option),
        })),
      };
    });
    return { options, groups };
  };
  return { workers: pool(models.workers), auditors: pool(models.auditors), isLoading: models.loading };
}

const poolFor = (catalog, key) => (WORKER_MODELS.has(key) ? catalog.workers : catalog.auditors);

/** What the two lists of a model offer and show. A model that is saved but was not found stays in its list. */
export function modelChoice(presetId, key, settings, catalog) {
  const { options, groups } = poolFor(catalog, key);
  const saved = savedModel(settings, key);
  const value = saved ? overrideBaseKey(saved) : "";
  const found = options.find((option) => option.key === value);
  let hint = "";
  if (options.length === 0) hint = catalog.isLoading ? "Looking for models…" : "No models found yet";
  const levels = [...(found?.efforts ?? [])];
  if (saved?.effort && !levels.includes(saved.effort)) levels.push(saved.effort);
  return {
    value,
    defaultText: `Default: ${defaultModel(presetId, key)}`,
    unknown: saved && !found ? { value, text: formatRoleOverrideLabel(withoutEffort(saved)) } : null,
    groups,
    hint,
    effort: saved?.effort ?? "",
    efforts: levels.length === 0 ? [] : [
      { value: "", text: found?.effortDefault ? `Default (${found.effortDefault})` : "Default" },
      ...levels.map((level) => ({ value: level, text: level })),
    ],
  };
}

/** The setting for another model. It keeps the effort if the new model has it, too. */
export function chooseModel(key, value, settings, catalog) {
  if (!value) return null;
  const saved = savedModel(settings, key);
  if (saved && overrideBaseKey(saved) === value) return saved;
  const option = poolFor(catalog, key).options.find((one) => one.key === value);
  if (!option) return saved; // it's no longer offered
  return overrideFromOption(option, option.efforts.includes(saved?.effort) ? saved.effort : undefined);
}

export function chooseEffort(key, effort, settings) {
  const saved = savedModel(settings, key);
  if (!saved) return null;
  const model = withoutEffort(saved);
  return effort ? { ...model, effort } : model;
}

/** One line on the models when something about them needs a word, otherwise "". */
export function modelsNote(models) {
  if (models.error) return `The models could not be loaded: ${models.error}`;
  if (models.loading) return ""; // the lists say so
  const agents = Array.isArray(models.agents) ? models.agents : [];
  const titles = agentTitleMap(models);
  const missing = agents.filter((entry) => entry?.error || entry?.fallback === true).map((entry) => titles[entry.agent] ?? entry.agent);
  return [
    missing.length > 0 ? `Not everything could be asked for its models: ${missing.join(", ")}. The lists may be incomplete.` : "",
    ...agents.map((entry) => entry?.note).filter((note) => typeof note === "string" && note),
  ].filter(Boolean).join(" ");
}

// The pipeline

const STEPS = Object.freeze([
  { name: "Plan", badge: "architect" },
  { name: "Build", badge: "implementor" },
  { name: "Compile", badge: "compiler" },
  { name: "Review", badge: "auditor" },
  { name: "Judge", badge: "judge" },
  { name: "Debloat", badge: "debloater" },
  { name: "Push", badge: "orchestrator" },
]);
const STEP_STATES = Object.freeze({ done: "done", active: "working", failed: "failed", pending: "waiting" });

/** The steps of a run with their state: done, working, failed or waiting. */
export function pipelineSteps(run) {
  return resolvePipelineStages(run.stage, run.status)
    .map((state, index) => ({ ...STEPS[index], state: STEP_STATES[state] }))
    .filter((step) => step.name !== "Debloat" || run.debloat !== null); // a run from before that step skipped it
}

/** What there is to say about the run as a whole. */
export function runNote(run) {
  const most = OPERATION_PRESETS.high.maxPatchCycles;
  const round = Number.isFinite(run.patchCycle) ? Math.max(0, Math.floor(run.patchCycle)) : 0;
  if (run.escalated || round > most) return "It stopped and needs your decision.";
  return round > 0 ? `Fixing what the reviews found, round ${round} of ${most}` : "";
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The reviews of a run. What they found stays hidden until all of them are in, so that none can follow another. */
export function reviewState(run, settings) {
  const board = resolveBillboard(run, settings);
  const reviewers = board.slots.map(({ name, locked, findings, blocking, verdict }) => {
    let text = locked ? "Handed in" : "Not yet";
    if (board.unlocked) text = findings === 0 ? "Nothing found" : `${plural(findings, "finding")}, ${blocking} blocking`;
    return { name, text: board.unlocked && verdict ? `${text}. ${verdict}` : text };
  });
  const summary = board.unlocked
    ? `${plural(board.findings, "finding")}, ${board.blocking} blocking`
    : `${board.lockedCount} of ${board.expected.length} are in. What they found stays hidden until all are.`;
  return { summary, reviewers, verdict: board.unlocked ? board.verdict || "Not yet" : "" };
}
