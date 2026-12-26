// Applies a workspace's settings over the hub config, and resolves which workspace covers a folder.
import { isPlainObject } from "../harness-hub/protocol.js";
import { isWithinRoot, normalizeForCompare } from "../gemini-files.js";
import { canonical } from "../locks.js";
import { approvalGateError } from "../delegation/policy.js";
import { findCopy } from "../parts/origin.js";
import { ACTION_GATES } from "../delegation/action-gates.js";
import {
  effortProblem,
  mergeJobs,
  modelProblem,
  readWorkspacesDetailed,
  workspaceFitError,
} from "./store.js";

const REPLACED_KEYS = Object.freeze([
  "helperSkills", "helperTools", "defaultTimeoutSec", "readOnlyFallback", "editFallback",
]);
const RANK = Object.freeze({ allow: 0, confirm: 1, deny: 2 });

function cloneValue(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function safeCanonical(folder) {
  if (typeof folder !== "string" || !folder) return undefined;
  try {
    return canonical(folder);
  } catch {
    return undefined;
  }
}

/** The real path of a folder, or of the folder it stands for when a run of parts made it as a copy of a project. */
function inProject(folder) {
  const real = safeCanonical(folder);
  return real === undefined ? undefined : safeCanonical(findCopy(real)?.folder ?? real);
}

/** The deepest workspace whose folder contains `folder`, using real paths and ignoring case on Windows. */
export function findWorkspace(workspaces, folder) {
  if (!isPlainObject(workspaces)) return undefined;
  const folderCanonical = safeCanonical(folder);
  if (folderCanonical === undefined) return undefined;
  let best;
  for (const [name, workspace] of Object.entries(workspaces)) {
    if (!isPlainObject(workspace) || typeof workspace.path !== "string" || !workspace.path) continue;
    const workspaceCanonical = safeCanonical(workspace.path);
    if (workspaceCanonical === undefined || !isWithinRoot(workspaceCanonical, folderCanonical)) continue;
    const depth = normalizeForCompare(workspaceCanonical).length;
    if (!best || depth > best.depth) best = { name, workspace, depth };
  }
  return best ? { name: best.name, workspace: best.workspace } : undefined;
}

/** The commands the user saved for the project that `folder` belongs to: { path, prepare, test }, or undefined without a test command. */
export function projectCommands(stateDir, folder) {
  const { workspaces } = readWorkspacesDetailed(stateDir, { cache: true });
  const { workspace } = findWorkspace(workspaces, inProject(folder)) ?? {};
  const { prepareCommand, testCommand } = workspace?.settings ?? {};
  if (!testCommand) return undefined;
  return { path: canonical(workspace.path), prepare: prepareCommand?.trim(), test: testCommand.trim() };
}

function stricter(left, right) {
  const a = left ?? "allow";
  const b = right ?? "allow";
  return (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a;
}

/**
 * The tighter of two approvalGates settings, rule by rule and role by role (allow < confirm < deny).
 * A broken base setting stays broken instead of being replaced by a workspace. Pure; neither input changes.
 */
export function mergeApprovalGates(base, workspace) {
  if (base !== undefined && approvalGateError({ approvalGates: base }) !== undefined) return base;
  if (workspace === undefined) return base;
  if (approvalGateError({ approvalGates: workspace }) !== undefined) return base;
  const b = isPlainObject(base) ? base : {};
  const w = isPlainObject(workspace) ? workspace : {};
  const merged = {};
  for (const gate of ACTION_GATES) {
    const left = b[gate];
    const right = w[gate];
    if (left === undefined && right === undefined) continue;
    merged[gate] = stricter(left, right);
  }
  const bEdit = isPlainObject(b.edit) ? b.edit : undefined;
  const wEdit = isPlainObject(w.edit) ? w.edit : undefined;
  if (bEdit !== undefined || wEdit !== undefined) {
    const edit = {};
    if (bEdit?.default !== undefined || wEdit?.default !== undefined) {
      edit.default = stricter(bEdit?.default, wEdit?.default);
    }
    const roles = new Set([
      ...Object.keys(isPlainObject(bEdit?.roles) ? bEdit.roles : {}),
      ...Object.keys(isPlainObject(wEdit?.roles) ? wEdit.roles : {}),
    ]);
    if (roles.size) {
      edit.roles = Object.fromEntries([...roles].map((role) => [
        role,
        stricter(
          isPlainObject(bEdit?.roles) ? bEdit.roles[role] : undefined,
          isPlainObject(wEdit?.roles) ? wEdit.roles[role] : undefined,
        ),
      ]));
    }
    merged.edit = edit;
  }
  return merged;
}

/** The hub config with one workspace's settings applied. Returns the same object when no workspace covers `folder`. */
export function workspaceConfig(config, workspaces, folder) {
  const found = findWorkspace(workspaces, folder);
  if (!found) return { config, name: undefined };
  const settings = isPlainObject(found.workspace.settings) ? found.workspace.settings : {};
  const base = isPlainObject(config) ? config : {};
  const next = { ...base };
  for (const key of REPLACED_KEYS) {
    if (Object.hasOwn(settings, key)) next[key] = cloneValue(settings[key]);
  }
  if (Object.hasOwn(settings, "jobs")) next.jobs = mergeJobs(base.jobs, settings.jobs);
  if (Object.hasOwn(settings, "approvalGates")) {
    next.approvalGates = mergeApprovalGates(base.approvalGates, settings.approvalGates);
  }
  if (Object.hasOwn(settings, "agents") && isPlainObject(settings.agents)) {
    const baseAgents = isPlainObject(base.agents) ? base.agents : {};
    const nextAgents = new Map(Object.entries(baseAgents));
    for (const [agentName, override] of Object.entries(settings.agents)) {
      if (!isPlainObject(override)) continue;
      const baseAgent = nextAgents.get(agentName);
      if (!isPlainObject(baseAgent)) continue;
      let copied;
      const copy = () => (copied ??= { ...baseAgent });
      if (override.enabled === false && baseAgent.enabled !== false) copy().enabled = false;
      if (Object.hasOwn(override, "model")
          && modelProblem(baseAgent, agentName, override.model) === undefined
          && baseAgent.model !== override.model) {
        copy().model = override.model;
      }
      if (Object.hasOwn(override, "effort")
          && effortProblem(baseAgent, agentName, override.effort) === undefined
          && baseAgent.effort !== override.effort) {
        copy().effort = override.effort;
      }
      if (copied) nextAgents.set(agentName, copied);
    }
    next.agents = Object.fromEntries(nextAgents);
  }
  return { config: next, name: found.name };
}

/**
 * The config for one folder, or a problem when the workspaces file or an entry for this folder or one below it is broken.
 * Broken entries for other folders are ignored; an entry whose path cannot be read makes every folder unsafe.
 * A helper that starts above a workspace can work inside it, so the gates of those below count as well. They are only about
 * editing, so a call that only reads (`isEditing` false) does not need them.
 * A copy that a run of parts made has the rules of its project. Throws when nobody can tell which project that is.
 */
export function resolveWorkspace(stateDir, config, askedFolder, { isEditing = true } = {}) {
  const state = readWorkspacesDetailed(stateDir, { cache: true });
  if (state.fileProblem) return { config, name: undefined, problem: state.fileProblem };
  if (state.missing) return { config, name: undefined, problem: undefined };
  const folderCanonical = inProject(askedFolder);
  for (const entry of state.broken) {
    if (!entry.pathKey || !entry.pathCanonical) {
      return { config, name: undefined, problem: entry.reason };
    }
    if (folderCanonical !== undefined
        && (isWithinRoot(entry.pathCanonical, folderCanonical) || (isEditing && isWithinRoot(folderCanonical, entry.pathCanonical)))) {
      return { config, name: undefined, problem: entry.reason };
    }
  }
  if (folderCanonical === undefined) return { config, name: undefined, problem: undefined };
  const gatesBelow = [];
  for (const [name, workspace] of Object.entries(state.workspaces)) {
    const workspaceCanonical = safeCanonical(workspace.path);
    if (workspaceCanonical === undefined) continue;
    if (isWithinRoot(workspaceCanonical, folderCanonical)) {
      const problem = workspaceFitError(name, workspace, { config, others: state.workspaces });
      if (problem) return { config, name: undefined, problem };
    } else if (isWithinRoot(folderCanonical, workspaceCanonical) && workspace.settings?.approvalGates) {
      gatesBelow.push(workspace.settings.approvalGates);
    }
  }
  const base = gatesBelow.length ? { ...config, approvalGates: gatesBelow.reduce(mergeApprovalGates, config.approvalGates) } : config;
  return { ...workspaceConfig(base, state.workspaces, folderCanonical), problem: undefined };
}
