// Named project folders with their own hub settings, stored in <stateDir>/local/workspaces.json.
// The user owns this file; nothing is ever read from inside a project folder.
import { realpathSync, statSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { helperToolsError, fallbackError, effortOptionsFor } from "../config.js";
import { helperJobsError } from "../helper-jobs.js";
import { approvalGateError } from "../delegation/policy.js";
import { MAX_TIMEOUT_SEC } from "../delegation/prepare.js";
import { ALLOWED_MODELS } from "../gemini.js";
import { normalizeForCompare } from "../gemini-files.js";
import { canonical, withMutex } from "../locks.js";
import { isPlainObject, writeJsonFile } from "../harness-hub/protocol.js";
import { helperSkillNames } from "../runner.js";

export const WORKSPACES_VERSION = 1;
export const MAX_WORKSPACES = 100;
export const MAX_DESCRIPTION_CHARS = 200;
export const WORKSPACE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Settings with a command that the hub runs without asking. */
export const COMMAND_KEYS = Object.freeze(["prepareCommand", "testCommand"]);
export const SETTINGS_KEYS = Object.freeze([
  "helperSkills", "helperTools", "jobs", "defaultTimeoutSec", "approvalGates",
  "readOnlyFallback", "editFallback", "agents", ...COMMAND_KEYS,
]);
const WORKSPACE_KEYS = Object.freeze(["path", "description", "settings"]);
const AGENT_KEYS = Object.freeze(["enabled", "model", "effort"]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_MODEL_CHARS = 100;
const MAX_COMMAND_CHARS = 500;

function quoted(value) {
  let text;
  try {
    text = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  } catch {
    text = "?";
  }
  return text.length > 60 ? text.slice(0, 60) + "…" : text;
}

export function workspacesPath(stateDir) {
  return join(stateDir, "local", "workspaces.json");
}

function canonicalForCompare(folder) {
  try {
    return canonical(folder);
  } catch {
    try {
      return resolve(folder);
    } catch {
      return undefined;
    }
  }
}

function pathKey(folder) {
  const found = canonicalForCompare(folder);
  return found === undefined ? undefined : normalizeForCompare(found);
}

function timeoutError(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_SEC) {
    return `defaultTimeoutSec must be a positive finite number of seconds up to ${MAX_TIMEOUT_SEC}.`;
  }
  return undefined;
}

function commandError(key, value) {
  const length = typeof value === "string" ? value.trim().length : 0;
  if (length >= 1 && length <= MAX_COMMAND_CHARS && !CONTROL_CHARACTERS.test(value)) return undefined;
  return `${key} must be a single line of 1 to ${MAX_COMMAND_CHARS} characters without control characters.`;
}

function modelFormatError(label, model) {
  if (typeof model === "string" && model.length > 0 && model.length <= MAX_MODEL_CHARS
    && !/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(model)) return undefined;
  return `${label} must be a non-empty string up to ${MAX_MODEL_CHARS} characters without whitespace or control characters.`;
}

/** Why a model cannot be set for this agent, or undefined when it can. Mirrors the runner's model rule. */
export function modelProblem(agent, agentName, model) {
  const label = `agents.${agentName}.model`;
  const formatError = modelFormatError(label, model);
  if (formatError) return formatError;
  if (!isPlainObject(agent)) return `${label} names agent ${quoted(agentName)}, which is not in the current config.`;
  if (agent.provider === "gemini") {
    if (!ALLOWED_MODELS.includes(model)) {
      return `${label} is not an allowed Gemini reader model. Allowed models: ${ALLOWED_MODELS.join(", ")}.`;
    }
    return undefined;
  }
  if (agent.dynamicRoutes) {
    return `${label} cannot be set: agent ${quoted(agentName)} takes a model only with a provider from a saved DSH route.`;
  }
  if (!Array.isArray(agent.modelArgs) || !agent.modelArgs.length) {
    return `${label} cannot be set: agent ${quoted(agentName)} has no model option.`;
  }
  return undefined;
}

/** Why an effort cannot be set for this agent's normal route, or undefined when it can. */
export function effortProblem(agent, agentName, effort) {
  const label = `agents.${agentName}.effort`;
  const efforts = isPlainObject(agent) ? effortOptionsFor(agent) : undefined;
  if (!efforts) {
    return `${label} cannot be set: agent ${quoted(agentName)} has no effort setting in the current config.`;
  }
  if (typeof effort !== "string" || !efforts.includes(effort)) {
    return `${label} has invalid effort ${quoted(effort)}. Agent ${quoted(agentName)} allows: ${efforts.join(", ")}.`;
  }
  return undefined;
}

/** Merge workspace job overrides into the hub job table. A null entry removes the job. */
export function mergeJobs(baseJobs, workspaceJobs) {
  const merged = new Map(isPlainObject(baseJobs) ? Object.entries(baseJobs) : []);
  if (isPlainObject(workspaceJobs)) {
    for (const [name, job] of Object.entries(workspaceJobs)) {
      if (job === null) merged.delete(name);
      else merged.set(name, isPlainObject(job) ? structuredClone(job) : job);
    }
  }
  return Object.fromEntries(merged);
}

function descriptionError(description) {
  if (typeof description !== "string" || description.length > MAX_DESCRIPTION_CHARS || CONTROL_CHARACTERS.test(description)) {
    return `description must be a single line of at most ${MAX_DESCRIPTION_CHARS} characters without control characters.`;
  }
  return undefined;
}

function pathError(path) {
  if (typeof path !== "string" || !path || CONTROL_CHARACTERS.test(path) || !isAbsolute(path)) {
    return "path must be an absolute folder path.";
  }
  return undefined;
}

/** Checks that need no hub config; used both when reading the file and when validating an entry. */
function settingsStructureError(settings) {
  if (settings === undefined) return undefined;
  if (!isPlainObject(settings)) return "settings must be an object.";
  const unknown = Object.keys(settings).find((key) => !SETTINGS_KEYS.includes(key));
  if (unknown !== undefined) {
    return `settings has unknown key ${quoted(unknown)}. Allowed keys: ${SETTINGS_KEYS.join(", ")}.`;
  }
  if (Object.hasOwn(settings, "helperSkills")) {
    try {
      helperSkillNames({ helperSkills: settings.helperSkills }, false, []);
    } catch (error) {
      return error?.message ?? String(error);
    }
  }
  if (Object.hasOwn(settings, "helperTools")) {
    const problem = helperToolsError({ helperTools: settings.helperTools });
    if (problem) return problem;
  }
  if (Object.hasOwn(settings, "defaultTimeoutSec")) {
    const problem = timeoutError(settings.defaultTimeoutSec);
    if (problem) return problem;
  }
  for (const key of COMMAND_KEYS) {
    if (Object.hasOwn(settings, key)) {
      const problem = commandError(key, settings[key]);
      if (problem) return problem;
    }
  }
  if (Object.hasOwn(settings, "approvalGates")) {
    const problem = approvalGateError({ approvalGates: settings.approvalGates });
    if (problem) return problem;
  }
  if (Object.hasOwn(settings, "jobs")) {
    const jobs = settings.jobs;
    if (!isPlainObject(jobs)) return "jobs must be an object whose keys are job names.";
    for (const [jobName, job] of Object.entries(jobs)) {
      if (job !== null && !isPlainObject(job)) {
        return `job ${quoted(jobName)} must be an object, or null to remove that job.`;
      }
    }
  }
  for (const key of ["readOnlyFallback", "editFallback"]) {
    if (Object.hasOwn(settings, key) && !isPlainObject(settings[key])) {
      return `${key} must be an object of agent names.`;
    }
  }
  if (Object.hasOwn(settings, "agents")) {
    const agents = settings.agents;
    if (!isPlainObject(agents)) return "agents must be an object whose keys are agent names.";
    for (const [agentName, override] of Object.entries(agents)) {
      if (!isPlainObject(override)) return `agents.${agentName} must be an object.`;
      const unknownKey = Object.keys(override).find((key) => !AGENT_KEYS.includes(key));
      if (unknownKey !== undefined) {
        return `agents.${agentName} has unknown key ${quoted(unknownKey)}. Allowed keys: ${AGENT_KEYS.join(", ")}.`;
      }
      if (Object.hasOwn(override, "enabled")) {
        if (override.enabled !== false) {
          return `agents.${agentName}.enabled may only be false; a workspace cannot switch an agent on.`;
        }
      }
      if (Object.hasOwn(override, "model")) {
        const problem = modelFormatError(`agents.${agentName}.model`, override.model);
        if (problem) return problem;
      }
      if (Object.hasOwn(override, "effort") && (typeof override.effort !== "string" || !override.effort)) {
        return `agents.${agentName}.effort must be a non-empty string.`;
      }
    }
  }
  return undefined;
}

function entryStructureError(name, workspace) {
  if (typeof name !== "string" || !WORKSPACE_NAME_PATTERN.test(name)) {
    return `workspace name ${quoted(name)} must match ${WORKSPACE_NAME_PATTERN.source}.`;
  }
  return workspaceShapeError(workspace);
}

function workspaceShapeError(workspace) {
  if (!isPlainObject(workspace)) return "must be an object with path, description and settings.";
  const unknown = Object.keys(workspace).find((key) => !WORKSPACE_KEYS.includes(key));
  if (unknown !== undefined) {
    return `has unknown key ${quoted(unknown)}. Allowed keys: ${WORKSPACE_KEYS.join(", ")}.`;
  }
  if (!Object.hasOwn(workspace, "path")) return "needs an absolute folder path.";
  const pathProblem = pathError(workspace.path);
  if (pathProblem) return pathProblem;
  if (Object.hasOwn(workspace, "description") && workspace.description !== undefined) {
    const descProblem = descriptionError(workspace.description);
    if (descProblem) return descProblem;
  }
  return settingsStructureError(workspace.settings);
}

function configSettingsError(settings, config) {
  if (settings === undefined) return undefined;
  const base = isPlainObject(config) ? config : {};
  if (Object.hasOwn(settings, "jobs")) {
    const candidate = { ...base, jobs: mergeJobs(base.jobs, settings.jobs) };
    const problem = helperJobsError(candidate);
    if (problem) return problem;
  }
  for (const key of ["readOnlyFallback", "editFallback"]) {
    if (!Object.hasOwn(settings, key)) continue;
    const candidate = { agents: isPlainObject(base.agents) ? base.agents : {}, [key]: settings[key] };
    const problem = fallbackError(candidate, key);
    if (problem) return problem;
  }
  if (Object.hasOwn(settings, "agents")) {
    const agents = settings.agents;
    const baseAgents = isPlainObject(base.agents) ? base.agents : {};
    for (const [agentName, override] of Object.entries(agents)) {
      if (!Object.hasOwn(baseAgents, agentName)) {
        return `agents.${agentName} names an agent that is not in the current config.`;
      }
      const agent = baseAgents[agentName];
      if (Object.hasOwn(override, "model")) {
        const problem = modelProblem(agent, agentName, override.model);
        if (problem) return problem;
      }
      if (Object.hasOwn(override, "effort")) {
        const problem = effortProblem(agent, agentName, override.effort);
        if (problem) return problem;
      }
    }
  }
  return undefined;
}

function entryError(name, workspace, { config, others, requireExisting }) {
  if (typeof name !== "string" || !WORKSPACE_NAME_PATTERN.test(name)) {
    return `Workspace name ${quoted(name)} must match ${WORKSPACE_NAME_PATTERN.source}.`;
  }
  if (!isPlainObject(workspace)) return `Workspace ${quoted(name)} must be an object with path, description and settings.`;
  const unknown = Object.keys(workspace).find((key) => !WORKSPACE_KEYS.includes(key));
  if (unknown !== undefined) {
    return `Workspace ${quoted(name)} has unknown key ${quoted(unknown)}. Allowed keys: ${WORKSPACE_KEYS.join(", ")}.`;
  }
  if (!Object.hasOwn(workspace, "path")) return `Workspace ${quoted(name)} needs an absolute folder path.`;
  const pathProblem = pathError(workspace.path);
  if (pathProblem) return `Workspace ${quoted(name)}: ${pathProblem}`;
  if (requireExisting) {
    let stat;
    try {
      stat = statSync(workspace.path);
    } catch {
      return `Workspace ${quoted(name)}: folder ${workspace.path} does not exist.`;
    }
    if (!stat.isDirectory()) return `Workspace ${quoted(name)}: ${workspace.path} is not a folder.`;
  }
  if (Object.hasOwn(workspace, "description") && workspace.description !== undefined) {
    const descProblem = descriptionError(workspace.description);
    if (descProblem) return `Workspace ${quoted(name)}: ${descProblem}`;
  }
  const shapeProblem = settingsStructureError(workspace.settings);
  if (shapeProblem) return `Workspace ${quoted(name)}: ${shapeProblem}`;
  const settingsProblem = configSettingsError(workspace.settings, config);
  if (settingsProblem) return `Workspace ${quoted(name)}: ${settingsProblem}`;

  const list = isPlainObject(others) ? Object.entries(others).filter(([otherName]) => otherName !== name) : [];
  if (!Object.hasOwn(others ?? {}, name) && list.length >= MAX_WORKSPACES) {
    return `At most ${MAX_WORKSPACES} workspaces can be saved.`;
  }
  const mine = pathKey(workspace.path);
  for (const [otherName, other] of list) {
    if (!isPlainObject(other) || typeof other.path !== "string") continue;
    if (mine !== undefined && pathKey(other.path) === mine) {
      return `Workspace ${quoted(name)} uses folder ${workspace.path}, which is already used by workspace ${quoted(otherName)}.`;
    }
  }
  return undefined;
}

/** Why a workspace is invalid, or undefined when it is valid. */
export function workspaceError(name, workspace, { config, others } = {}) {
  try {
    return entryError(name, workspace, { config, others, requireExisting: true });
  } catch {
    return `Workspace ${quoted(name)} could not be read.`;
  }
}

/** Why a saved workspace no longer fits the current config, without requiring its folder to still exist. */
export function workspaceFitError(name, workspace, { config, others } = {}) {
  try {
    return entryError(name, workspace, { config, others: others ?? {}, requireExisting: false });
  } catch {
    return `Workspace ${quoted(name)} could not be read.`;
  }
}

function fileProblem(message) {
  return {
    ok: false,
    missing: false,
    fileProblem: message,
    workspaces: {},
    problems: [message],
    broken: [],
  };
}

function emptyMissing() {
  return { ok: true, missing: true, fileProblem: undefined, workspaces: {}, problems: [], broken: [] };
}

function inspectText(text) {
  let document;
  try {
    document = JSON.parse(text.replace(/^\ufeff/, ""));
  } catch (error) {
    return fileProblem(`Workspaces file could not be read: ${error?.message ?? "invalid JSON"}.`);
  }
  if (!isPlainObject(document)) return fileProblem("Workspaces file must be a JSON object with version and workspaces.");
  const unknownRoot = Object.keys(document).find((key) => !["version", "workspaces"].includes(key));
  if (unknownRoot !== undefined) return fileProblem(`Workspaces file has unknown key ${quoted(unknownRoot)}.`);
  if (document.version !== WORKSPACES_VERSION) {
    return fileProblem(`Workspaces file has unsupported version ${quoted(document.version)}; expected ${WORKSPACES_VERSION}.`);
  }
  if (!isPlainObject(document.workspaces)) return fileProblem("Workspaces file must have a workspaces object.");
  const entries = Object.entries(document.workspaces);
  if (entries.length > MAX_WORKSPACES) {
    return fileProblem(`Workspaces file has ${entries.length} workspaces; at most ${MAX_WORKSPACES} are allowed.`);
  }
  const problems = [];
  const broken = [];
  const valid = new Map();
  const seenPaths = new Map();
  for (const [name, workspace] of entries) {
    const structure = entryStructureError(name, workspace);
    if (structure) {
      const reason = `Workspace ${quoted(name)}: ${structure}`;
      problems.push(reason);
      let pathCanonical;
      let key;
      if (isPlainObject(workspace) && typeof workspace.path === "string" && workspace.path && isAbsolute(workspace.path)) {
        pathCanonical = canonicalForCompare(workspace.path);
        key = pathCanonical === undefined ? undefined : normalizeForCompare(pathCanonical);
      }
      broken.push({ name, reason, pathCanonical, pathKey: key });
      continue;
    }
    const key = pathKey(workspace.path);
    if (key !== undefined && seenPaths.has(key)) {
      const reason = `Workspace ${quoted(name)} uses folder ${workspace.path}, which is already used by workspace ${quoted(seenPaths.get(key))}.`;
      problems.push(reason);
      broken.push({ name, reason, pathCanonical: canonicalForCompare(workspace.path), pathKey: key });
      continue;
    }
    if (key !== undefined) seenPaths.set(key, name);
    valid.set(name, workspace);
  }
  return {
    ok: true,
    missing: false,
    fileProblem: undefined,
    workspaces: Object.fromEntries(valid),
    problems,
    broken,
  };
}

function statKey(file) {
  try {
    const stat = statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    return error?.code === "ENOENT" ? "missing" : `error:${error?.code ?? "unknown"}`;
  }
}

const cache = new Map();

/** Detailed read used inside this module and by overlay.js. `cache` rereads only when size or time changed. */
export function readWorkspacesDetailed(stateDir, { cache: useCache = false } = {}) {
  const file = workspacesPath(stateDir);
  const key = statKey(file);
  if (useCache) {
    const stored = cache.get(file);
    if (stored && stored.key === key) return stored.result;
  }
  let result;
  if (key === "missing") {
    result = emptyMissing();
  } else if (key.startsWith("error:")) {
    result = fileProblem(`Workspaces file could not be read (${key.slice(6)}).`);
  } else {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      result = fileProblem(`Workspaces file could not be read: ${error?.message ?? String(error)}.`);
    }
    if (!result) result = inspectText(text);
  }
  if (useCache) cache.set(file, { key, result });
  else cache.delete(file);
  return result;
}

/** The workspaces file as saved; never throws. */
export function readWorkspaces(stateDir) {
  try {
    const result = readWorkspacesDetailed(stateDir);
    return { workspaces: result.workspaces, problems: result.problems };
  } catch (error) {
    return { workspaces: {}, problems: [`Workspaces file could not be read: ${error?.message ?? String(error)}.`] };
  }
}

function normalizeForSave(workspace) {
  const saved = { path: realpathSync.native(workspace.path) };
  if (Object.hasOwn(workspace, "description") && workspace.description !== undefined) {
    saved.description = workspace.description;
  }
  saved.settings = workspace.settings === undefined ? {} : structuredClone(workspace.settings);
  return saved;
}

function assertWritableState(state) {
  if (!state.ok || state.fileProblem) {
    throw new Error(`${state.fileProblem ?? "Workspaces file is broken."} It was not changed.`);
  }
  if (state.problems.length) {
    throw new Error(`${state.problems[0]} The workspaces file was not changed.`);
  }
}

/** The workspace with this name. Throws when there is none or when its entry or the file is broken. */
export function savedWorkspace(state, name) {
  if (state.fileProblem) throw new Error(state.fileProblem);
  if (Object.hasOwn(state.workspaces, name)) return state.workspaces[name];
  throw new Error(state.broken.find((entry) => entry.name === name)?.reason ?? `Workspace ${quoted(name)} is not defined.`);
}

function writeWorkspaces(stateDir, workspaces) {
  writeJsonFile(workspacesPath(stateDir), { version: WORKSPACES_VERSION, workspaces });
  cache.delete(workspacesPath(stateDir));
}

/** `change` gets the saved state and returns the workspace to save, under one lock for reading and writing. */
function storeWorkspace(stateDir, name, config, change) {
  return withMutex(join(stateDir, "locks"), () => {
    const state = readWorkspacesDetailed(stateDir);
    assertWritableState(state);
    const workspace = change(state);
    const problem = workspaceError(name, workspace, { config: config ?? {}, others: state.workspaces });
    if (problem) throw new Error(problem);
    let saved;
    try {
      saved = normalizeForSave(workspace);
    } catch (error) {
      throw new Error(`Workspace ${quoted(name)}: folder could not be resolved: ${error?.message ?? String(error)}.`);
    }
    writeWorkspaces(stateDir, Object.fromEntries([...Object.entries(state.workspaces), [name, saved]]));
    return saved;
  });
}

/** Save or replace one workspace. Throws when invalid or when the file is broken. */
export async function saveWorkspace(stateDir, name, workspace, { config } = {}) {
  return storeWorkspace(stateDir, name, config, () => workspace);
}

/** Change the settings of a saved workspace: `change` gets a copy of them and edits it. */
export async function changeWorkspaceSettings(stateDir, name, change, { config } = {}) {
  return storeWorkspace(stateDir, name, config, (state) => {
    const workspace = structuredClone(savedWorkspace(state, name));
    workspace.settings ??= {};
    change(workspace.settings);
    return workspace;
  });
}

/** Remove one workspace. Says nothing about project files because this file never touches them. */
export async function removeWorkspace(stateDir, name) {
  return withMutex(join(stateDir, "locks"), async () => {
    const state = readWorkspacesDetailed(stateDir);
    assertWritableState(state);
    savedWorkspace(state, name);
    writeWorkspaces(stateDir, Object.fromEntries(Object.entries(state.workspaces).filter(([saved]) => saved !== name)));
  });
}
