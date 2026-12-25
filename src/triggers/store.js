// Trigger settings in <stateDir>/local/triggers.json and per-trigger runtime state in triggers-state.json.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ROLES, isPlainObject, retryWhileBusy, writeJsonFile } from "../harness-hub/protocol.js";
import { withMutex } from "../locks.js";
import { looksLikeSecret, sanitizeLabel, validEnvName } from "../connections/rules.js";
import { createNamedSettings } from "../named-settings.js";
import { MAX_TIMEOUT_SEC, sanitizeErrorText } from "../work-queue/store.js";
import { patternError } from "./files.js";
import { branchError } from "./git.js";
import { parseSchedule } from "./schedule.js";

export const MAX_TRIGGERS = 50;
export const MAX_TASK_CHARS = 20000;
export const MAX_FILE_PATTERNS = 20;
export const DEFAULT_SETTLE_SEC = 5;
export const TRIGGER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const MAX_SETTINGS_BYTES = 8 * 1024 * 1024;
const MAX_AGENT_CHARS = 100;
const MAX_MODEL_CHARS = 200;
const MAX_EFFORT_CHARS = 40;
const MAX_EVENTS = 50;
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const RESERVED_AGENT_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const TRIGGER_KEYS = new Set([
  "enabled", "when", "task", "agent", "model", "effort", "role", "alibaba", "timeoutSec", "folder", "catchUp",
]);
const WHEN_KINDS = ["schedule", "files", "git", "webhook"];
const STATE_KEYS = new Set(["lastFiredAt", "lastKey", "watched", "lastJobId", "lastError", "scheduleSeen"]);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export function triggerStateFile(stateDir) {
  return join(stateDir, "local", "triggers-state.json");
}

function cleanName(name) {
  return sanitizeLabel(name, 60);
}

function validTriggerName(name) {
  return typeof name === "string" && TRIGGER_NAME_PATTERN.test(name);
}

function singleLine(value, field, max) {
  if (typeof value !== "string" || !value.trim()) return `"${field}" must be non-empty text.`;
  if (CONTROL_RE.test(value)) return `"${field}" must be a single line without control characters.`;
  if (value.trim().length > max) return `"${field}" must be at most ${max} characters.`;
  return undefined;
}

function cleanScheduleSeen(value) {
  if (!isPlainObject(value)) return undefined;
  if (typeof value.schedule !== "string" || value.schedule.length === 0) return undefined;
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined;
  return { schedule: value.schedule, at: value.at };
}

function folderProblem(folder) {
  if (typeof folder !== "string" || !folder.trim()) return '"folder" must be a folder path.';
  if (CONTROL_RE.test(folder)) return '"folder" must not contain control characters.';
  if (folder !== folder.trim()) return '"folder" must not have leading or trailing spaces.';
  if (!(isAbsolute(folder) || /^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith("\\\\"))) {
    return '"folder" must be an absolute path.';
  }
  try {
    if (!statSync(folder).isDirectory()) return '"folder" does not exist or is not a folder.';
  } catch {
    return '"folder" does not exist or is not a folder.';
  }
  return undefined;
}

function checkWhen(when, trigger) {
  if (!isPlainObject(when)) return '"when" must be a JSON object.';
  const kinds = WHEN_KINDS.filter((kind) => Object.hasOwn(when, kind));
  if (kinds.length !== 1) return '"when" needs exactly one of schedule, files, git or webhook.';
  const kind = kinds[0];
  const allowed = kind === "files"
    ? new Set(["files", "settleSec"])
    : kind === "git"
      ? new Set(["git", "branch"])
      : new Set([kind]);
  for (const key of Object.keys(when)) {
    if (!allowed.has(key)) return `Unknown setting "${cleanName(key)}" in "when".`;
  }
  if (kind === "schedule") {
    const schedule = parseSchedule(when.schedule);
    if (schedule instanceof Error) return `"when.schedule" is invalid: ${schedule.message}`;
    return undefined;
  }
  if (kind === "files") {
    if (!Array.isArray(when.files) || when.files.length === 0 || when.files.length > MAX_FILE_PATTERNS) {
      return `"when.files" must be an array of 1 to ${MAX_FILE_PATTERNS} relative patterns.`;
    }
    for (let index = 0; index < when.files.length; index += 1) {
      const problem = patternError(when.files[index]);
      if (problem) return `"when.files[${index}]" ${problem}`;
    }
    if (Object.hasOwn(when, "settleSec")) {
      const value = when.settleSec;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 3600) {
        return '"when.settleSec" must be a number from 1 to 3600.';
      }
    }
    if (!Object.hasOwn(trigger, "folder")) return 'A files trigger needs a "folder".';
    return undefined;
  }
  if (kind === "git") {
    if (when.git !== "branch") return '"when.git" must be "branch".';
    const branchProblem = branchError(when.branch);
    if (branchProblem) return `"when.branch": ${branchProblem}`;
    if (!Object.hasOwn(trigger, "folder")) return 'A git trigger needs a "folder".';
    return undefined;
  }
  const webhook = when.webhook;
  if (!isPlainObject(webhook)) return '"when.webhook" must be a JSON object.';
  for (const key of Object.keys(webhook)) {
    if (key !== "secretEnv" && key !== "events") return `Unknown setting "${cleanName(key)}" in "when.webhook".`;
  }
  if (!validEnvName(webhook.secretEnv)) {
    return '"when.webhook.secretEnv" must be an environment variable name, not the secret itself.';
  }
  if (looksLikeSecret(webhook.secretEnv)) {
    return '"when.webhook.secretEnv" looks like a secret value; store the environment variable name instead.';
  }
  if (Object.hasOwn(webhook, "events")) {
    if (!Array.isArray(webhook.events) || webhook.events.length === 0 || webhook.events.length > MAX_EVENTS) {
      return `"when.webhook.events" must be an array of 1 to ${MAX_EVENTS} event names.`;
    }
    for (const event of webhook.events) {
      if (typeof event !== "string" || !event.trim() || event.length > 100 || CONTROL_RE.test(event)) {
        return '"when.webhook.events" must contain non-empty, single-line event names.';
      }
    }
  }
  return undefined;
}

/** What is wrong with one named trigger, or undefined when it is usable. Never echoes secret values. */
export function triggerError(name, trigger) {
  if (!validTriggerName(name)) {
    return "Trigger name must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
  }
  if (!isPlainObject(trigger)) return "Trigger must be a JSON object.";
  for (const key of Object.keys(trigger)) {
    if (!TRIGGER_KEYS.has(key)) return `Unknown setting "${cleanName(key)}".`;
  }
  if (typeof trigger.enabled !== "boolean") return '"enabled" must be true or false.';
  if (typeof trigger.task !== "string" || trigger.task.length < 1 || trigger.task.length > MAX_TASK_CHARS) {
    return `"task" must be a string of 1 to ${MAX_TASK_CHARS} characters.`;
  }
  if (!trigger.task.trim()) return '"task" must not be blank.';
  if (Object.hasOwn(trigger, "folder")) {
    const problem = folderProblem(trigger.folder);
    if (problem) return problem;
  }
  const whenProblem = checkWhen(trigger.when, trigger);
  if (whenProblem) return whenProblem;
  if (Object.hasOwn(trigger, "catchUp")) {
    if (typeof trigger.catchUp !== "boolean") return '"catchUp" must be true or false.';
    if (!Object.hasOwn(trigger.when, "schedule") || parseSchedule(trigger.when.schedule).kind !== "cron") {
      return '"catchUp" only works with a cron schedule; an "every" schedule goes on by itself.';
    }
  }

  const hasAgent = Object.hasOwn(trigger, "agent");
  if (hasAgent) {
    const problem = singleLine(trigger.agent, "agent", MAX_AGENT_CHARS);
    if (problem) return problem;
    const agent = trigger.agent.trim();
    if (!AGENT_NAME_PATTERN.test(agent) || RESERVED_AGENT_NAMES.has(agent)) {
      return '"agent" is not a valid agent name.';
    }
  }
  if (Object.hasOwn(trigger, "model")) {
    const problem = singleLine(trigger.model, "model", MAX_MODEL_CHARS);
    if (problem) return problem;
  }
  if (Object.hasOwn(trigger, "effort")) {
    const problem = singleLine(trigger.effort, "effort", MAX_EFFORT_CHARS);
    if (problem) return problem;
  }
  if (Object.hasOwn(trigger, "role")) {
    if (typeof trigger.role !== "string" || !ROLES.includes(trigger.role)) {
      return `"role" must be one of: ${ROLES.join(", ")}.`;
    }
  }
  if (Object.hasOwn(trigger, "alibaba") && typeof trigger.alibaba !== "boolean") {
    return '"alibaba" must be true or false.';
  }
  if (Object.hasOwn(trigger, "timeoutSec")) {
    const value = trigger.timeoutSec;
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_SEC) {
      return `"timeoutSec" must be a whole number from 1 to ${MAX_TIMEOUT_SEC}.`;
    }
  }
  if (!hasAgent && (Object.hasOwn(trigger, "model") || Object.hasOwn(trigger, "effort") || Object.hasOwn(trigger, "alibaba"))) {
    return '"model", "effort" and "alibaba" need an "agent".';
  }
  return undefined;
}

const NAME_RULE = "Trigger name must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
const settings = createNamedSettings({
  kind: "triggers", one: "Trigger", max: MAX_TRIGGERS, maxBytes: MAX_SETTINGS_BYTES, entryError: triggerError,
});

export const { pathOf: settingsFile, read: readTriggers } = settings;

const makesUpForMissedTimes = (trigger) => isPlainObject(trigger) && trigger.enabled === true && trigger.catchUp === true;

/** Saves or replaces one trigger. */
export function saveTrigger(stateDir, name, trigger) {
  return settings.save(stateDir, name, trigger, (previous) => clearScheduleSeen(stateDir, name, previous, trigger));
}

/** Removes one trigger and what it remembered, so a new one with its name starts from nothing. True when it existed. */
export async function removeTrigger(stateDir, name) {
  if (!validTriggerName(name)) throw new Error(NAME_RULE);
  return settings.update(stateDir, "removed", (triggers) => {
    if (!Object.hasOwn(triggers, name)) return false;
    delete triggers[name];
    const { states } = readTriggerStates(stateDir);
    if (Object.hasOwn(states, name)) {
      delete states[name];
      writeJsonFile(triggerStateFile(stateDir), { version: 1, triggers: states });
    }
    return true;
  });
}

/** Switches one trigger on or off and returns it. */
export async function setTriggerEnabled(stateDir, name, enabled) {
  if (!validTriggerName(name)) throw new Error(NAME_RULE);
  if (typeof enabled !== "boolean") throw new Error('"enabled" must be true or false.');
  return settings.update(stateDir, "changed", (triggers) => {
    if (!Object.hasOwn(triggers, name)) throw new Error(`Trigger "${name}" was not found.`);
    const trigger = triggers[name];
    triggers[name] = { ...trigger, enabled };
    // Switching off always works, also when the folder is gone.
    const error = enabled || !isPlainObject(trigger) ? triggerError(name, triggers[name]) : undefined;
    if (error) throw new Error(error);
    clearScheduleSeen(stateDir, name, trigger, triggers[name]);
    return triggers[name];
  });
}

/** Removes the catch-up marker when catching up begins: times that passed before were not missed. The caller holds the hub mutex. */
function clearScheduleSeen(stateDir, name, previous, next) {
  if (!makesUpForMissedTimes(next) || makesUpForMissedTimes(previous)) return;
  const { states, problems, isLocked } = readTriggerStates(stateDir);
  if (isLocked) throw new Error(problems[0]);
  const state = states[name];
  if (!state || !Object.hasOwn(state, "scheduleSeen")) return;
  const { scheduleSeen, ...rest } = state;
  states[name] = rest;
  writeJsonFile(triggerStateFile(stateDir), { version: 1, triggers: states });
}

/** Per-trigger runtime state read from triggers-state.json, never throwing. `isLocked`: there is a file, but it cannot be read. */
export function readTriggerStates(stateDir) {
  const file = triggerStateFile(stateDir);
  let text;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return { states: {}, problems: ["Trigger state file is not usable."] };
    text = retryWhileBusy(() => readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { states: {}, problems: [] };
    return { states: {}, problems: [`Could not read trigger state file (${error?.code ?? "error"}).`], isLocked: true };
  }
  let raw;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { states: {}, problems: ["Trigger state file is not valid JSON."] };
  }
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.triggers)) {
    return { states: {}, problems: ["Trigger state file has an invalid shape."] };
  }
  const states = {};
  for (const [name, state] of Object.entries(raw.triggers)) {
    if (!validTriggerName(name) || !isPlainObject(state)) continue;
    const clean = {};
    if (typeof state.lastFiredAt === "number" && Number.isFinite(state.lastFiredAt)) clean.lastFiredAt = state.lastFiredAt;
    if (typeof state.lastKey === "string") clean.lastKey = state.lastKey;
    if (typeof state.watched === "string") clean.watched = state.watched;
    if (typeof state.lastJobId === "string") clean.lastJobId = state.lastJobId;
    if (typeof state.lastError === "string") clean.lastError = sanitizeErrorText(state.lastError);
    const scheduleSeen = cleanScheduleSeen(state.scheduleSeen);
    if (scheduleSeen) clean.scheduleSeen = scheduleSeen;
    states[name] = clean;
  }
  return { states, problems: [] };
}

/** Atomically merge one trigger's runtime state fields under the hub mutex. */
export async function updateTriggerState(stateDir, name, patch) {
  if (!validTriggerName(name)) throw new Error("Invalid trigger name.");
  return withMutex(join(stateDir, "locks"), () => {
    const { states, problems, isLocked } = readTriggerStates(stateDir);
    if (isLocked) throw new Error(problems[0]); // writing now would drop what the file knows about the other triggers
    const previous = states[name] ?? {};
    const merged = { ...previous };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (!STATE_KEYS.has(key)) continue;
      if (value === undefined || value === null) delete merged[key];
      else merged[key] = value;
    }
    const clean = {};
    for (const key of STATE_KEYS) {
      if (!Object.hasOwn(merged, key)) continue;
      if (key === "lastError") clean[key] = sanitizeErrorText(merged[key]);
      else clean[key] = merged[key];
    }
    states[name] = clean;
    writeJsonFile(triggerStateFile(stateDir), { version: 1, triggers: states });
    return clean;
  });
}
