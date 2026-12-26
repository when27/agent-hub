// The `workspaces` CLI command. Returns an exit code (0 ok, 1 failed, 2 wrong usage) and never calls process.exit.
import { resolve } from "node:path";
import { HUB_ROOT, loadConfig } from "../config.js";
import { ROLES, isPlainObject } from "../harness-hub/protocol.js";
import { MAX_TIMEOUT_SEC } from "../delegation/prepare.js";
import { readStdinText } from "../stdin-text.js";
import {
  COMMAND_KEYS,
  changeWorkspaceSettings,
  WORKSPACE_NAME_PATTERN,
  readWorkspacesDetailed,
  removeWorkspace,
  savedWorkspace,
  saveWorkspace,
  workspaceError,
} from "./store.js";
import { mergeApprovalGates, resolveWorkspace } from "./overlay.js";
import { askWorkspaces, formatWorkspaceAnswers } from "./run.js";

const RESERVED_KEY_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const COMMAND_WARNING = "The hub runs this command in copies of the project when several workers build parts of it (the worker chain), with your account's permissions, on code that helpers wrote, and without asking each time.";
const USAGE_BASE = "Usage: agent-hub workspaces <list|show|add|set|unset|remove|which|run> ...";
const USAGE_LIST = "Usage: agent-hub workspaces list [--json]";
const USAGE_SHOW = "Usage: agent-hub workspaces show NAME";
const USAGE_ADD = "Usage: agent-hub workspaces add NAME [DIR] [--description T]";
const USAGE_SET = "Usage: agent-hub workspaces set NAME KEY JSON|- (prepareCommand and testCommand take plain text)";
const USAGE_UNSET = "Usage: agent-hub workspaces unset NAME KEY";
const USAGE_REMOVE = "Usage: agent-hub workspaces remove NAME";
const USAGE_WHICH = "Usage: agent-hub workspaces which [DIR]";
const USAGE_RUN = "Usage: agent-hub workspaces run NAME[,NAME...]|--all AGENT \"<prompt>\"|- [--edit] [--parallel N] [--model M] [--effort E] [--role R] [--timeout S] [--json]";

class UsageError extends Error {}

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function checkName(name) {
  if (typeof name !== "string" || !WORKSPACE_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid workspace name ${JSON.stringify(name)}. Use 1 to 40 lowercase letters, digits or hyphens, starting with a letter or digit.`);
  }
}

function parseSettingKey(key, usage) {
  if (typeof key !== "string" || !key || key.length > 200 || CONTROL_CHARACTERS.test(key)) {
    throw new UsageError(`${usage}\nInvalid setting key ${JSON.stringify(key)}.`);
  }
  const segments = key.split(".");
  if (segments.length > 8 || segments.some((segment) => !segment || RESERVED_KEY_SEGMENTS.has(segment))) {
    throw new UsageError(`${usage}\nSetting key ${JSON.stringify(key)} is not allowed.`);
  }
  return segments;
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function setPath(root, segments, value) {
  let target = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const part = segments[index];
    if (!Object.hasOwn(target, part) || target[part] === undefined || target[part] === null) {
      defineOwn(target, part, {});
    } else if (!isPlainObject(target[part])) {
      throw new Error(`Cannot set ${segments.join(".")}: ${segments.slice(0, index + 1).join(".")} is not an object.`);
    }
    target = target[part];
  }
  defineOwn(target, segments[segments.length - 1], value);
}

function deletePath(root, segments, key) {
  let target = root;
  const trail = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    const part = segments[index];
    if (!Object.hasOwn(target, part) || !isPlainObject(target[part])) {
      throw new Error(`Setting ${key} is not set.`);
    }
    trail.push({ parent: target, key: part, node: target[part] });
    target = target[part];
  }
  const last = segments[segments.length - 1];
  if (!Object.hasOwn(target, last)) throw new Error(`Setting ${key} is not set.`);
  delete target[last];
  for (let index = trail.length - 1; index >= 0; index -= 1) {
    const { parent, key: part, node } = trail[index];
    if (Object.keys(node).length === 0) delete parent[part];
    else break;
  }
}

function valueText(value) {
  return value === undefined ? "not set" : JSON.stringify(value);
}

function isCommandKey(segments) {
  return segments.length === 1 && COMMAND_KEYS.includes(segments[0]);
}

function commandRefusal(...command) {
  return new Error("This changes a command that runs without asking, so a person has to do it in their own terminal: "
    + `agent-hub workspaces ${command.join(" ")}`);
}

/** Replacing or removing a workspace takes its commands away too, so that needs a person as well. */
function refuseToLoseCommands({ stateDir, isInteractive }, name, ...command) {
  const settings = readWorkspacesDetailed(stateDir).workspaces[name]?.settings ?? {};
  if (!isInteractive && COMMAND_KEYS.some((key) => Object.hasOwn(settings, key))) throw commandRefusal(...command);
}

function diffLines(config, workspace) {
  const lines = [];
  const settings = isPlainObject(workspace.settings) ? workspace.settings : {};
  const hub = isPlainObject(config) ? config : {};
  const show = (label, value, hubValue) => {
    if (JSON.stringify(value) === JSON.stringify(hubValue)) return;
    lines.push(`${label}: ${JSON.stringify(value)} (hub: ${valueText(hubValue)})`);
  };
  for (const key of ["helperSkills", "helperTools", "defaultTimeoutSec", "readOnlyFallback", "editFallback"]) {
    if (Object.hasOwn(settings, key)) show(key, settings[key], hub[key]);
  }
  for (const key of COMMAND_KEYS) {
    if (Object.hasOwn(settings, key)) lines.push(`${key}: ${JSON.stringify(settings[key])}`);
  }
  if (Object.hasOwn(settings, "jobs") && isPlainObject(settings.jobs)) {
    const baseJobs = isPlainObject(hub.jobs) ? hub.jobs : {};
    for (const [job, value] of Object.entries(settings.jobs)) {
      if (value === null) {
        if (Object.hasOwn(baseJobs, job)) lines.push(`jobs.${job}: removed (hub: ${JSON.stringify(baseJobs[job])})`);
      } else if (JSON.stringify(value) !== JSON.stringify(baseJobs[job])) {
        const hubText = Object.hasOwn(baseJobs, job) ? ` (hub: ${JSON.stringify(baseJobs[job])})` : "";
        lines.push(`jobs.${job}: ${JSON.stringify(value)}${hubText}`);
      }
    }
  }
  if (Object.hasOwn(settings, "agents") && isPlainObject(settings.agents)) {
    const baseAgents = isPlainObject(hub.agents) ? hub.agents : {};
    for (const [agentName, override] of Object.entries(settings.agents)) {
      if (!isPlainObject(override)) continue;
      const baseAgent = isPlainObject(baseAgents[agentName]) ? baseAgents[agentName] : {};
      for (const field of ["enabled", "model", "effort"]) {
        if (!Object.hasOwn(override, field)) continue;
        const hubValue = field === "enabled" ? baseAgent.enabled : baseAgent[field];
        if (override[field] !== hubValue) lines.push(`agents.${agentName}.${field}: ${JSON.stringify(override[field])} (hub: ${valueText(hubValue)})`);
      }
    }
  }
  if (Object.hasOwn(settings, "approvalGates")) {
    const merged = mergeApprovalGates(hub.approvalGates, settings.approvalGates);
    if (JSON.stringify(merged) !== JSON.stringify(hub.approvalGates)) {
      lines.push(`approvalGates: ${JSON.stringify(merged)} (hub: ${valueText(hub.approvalGates)})`);
    }
  }
  return lines;
}

async function cmdList(args, context) {
  const { stateDir, stdout, stderr } = context;
  let json = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else throw new UsageError(USAGE_LIST);
  }
  const state = readWorkspacesDetailed(stateDir);
  const { workspaces, problems } = state;
  if (json) {
    stdout.write(`${JSON.stringify({ workspaces, problems }, null, 2)}\n`);
    return problems.length ? 1 : 0;
  }
  for (const problem of problems) writeLine(stderr, problem);
  const names = Object.keys(workspaces).sort();
  if (!names.length) {
    if (!problems.length) writeLine(stdout, "No workspaces are saved.");
    return problems.length ? 1 : 0;
  }
  for (const name of names) {
    const workspace = workspaces[name];
    const description = typeof workspace.description === "string" && workspace.description
      ? `  ${workspace.description}` : "";
    writeLine(stdout, `${name}  ${workspace.path}${description}`);
  }
  return problems.length ? 1 : 0;
}

async function cmdShow(args, context) {
  const { config, stateDir, stdout } = context;
  if (args.length !== 1) throw new UsageError(USAGE_SHOW);
  const name = args[0];
  checkName(name);
  const state = readWorkspacesDetailed(stateDir);
  const workspace = savedWorkspace(state, name);
  const settings = isPlainObject(workspace.settings) ? workspace.settings : {};
  writeLine(stdout, `name: ${name}`);
  writeLine(stdout, `path: ${workspace.path}`);
  writeLine(stdout, `description: ${typeof workspace.description === "string" ? workspace.description : "(none)"}`);
  writeLine(stdout, `settings: ${JSON.stringify(settings, null, 2)}`);
  const differences = diffLines(config, workspace);
  writeLine(stdout, "differences from hub settings:");
  if (differences.length) for (const line of differences) writeLine(stdout, `  ${line}`);
  else writeLine(stdout, "  none");
  const problem = workspaceError(name, workspace, { config, others: state.workspaces });
  if (problem) {
    writeLine(stdout, `problem: ${problem}`);
    return 1;
  }
  return 0;
}

async function cmdAdd(args, context) {
  const { config, stateDir, stdout } = context;
  let description;
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--description") {
      if (index + 1 >= args.length) throw new UsageError(USAGE_ADD);
      description = args[++index];
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(USAGE_ADD);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length < 1 || positionals.length > 2) throw new UsageError(USAGE_ADD);
  const [name, rawDir] = positionals;
  checkName(name);
  const dir = resolve(rawDir ?? process.cwd());
  const workspace = { path: dir, settings: {} };
  if (description !== undefined) workspace.description = description;
  refuseToLoseCommands(context, name, "add", name, dir);
  const saved = await saveWorkspace(stateDir, name, workspace, { config });
  writeLine(stdout, `Saved workspace ${JSON.stringify(name)} at ${saved.path}.`);
  return 0;
}

async function cmdSet(args, context) {
  const { config, stateDir, stdout, stdin, isInteractive } = context;
  if (args.length !== 3) throw new UsageError(USAGE_SET);
  const [name, key, rawValue] = args;
  checkName(name);
  const segments = parseSettingKey(key, USAGE_SET);
  const isCommand = isCommandKey(segments);
  const text = rawValue === "-" ? await readStdinText(stdin, { maxBytes: 1024 * 1024 }) : rawValue;
  let value;
  if (isCommand) {
    value = text.trim(); // exactly as it is typed: quotes in it belong to the command
    if (!isInteractive) throw commandRefusal("set", name, key, JSON.stringify(value));
  } else {
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new UsageError(`${USAGE_SET}\nInvalid JSON ${rawValue === "-" ? "on stdin" : "value"}: ${error?.message ?? "parse error"}.`);
    }
  }
  await changeWorkspaceSettings(stateDir, name, (settings) => setPath(settings, segments, value), { config });
  writeLine(stdout, `Set ${key} on workspace ${JSON.stringify(name)}.`);
  if (isCommand && /^"[^"]*"$/.test(value)) writeLine(stdout, `The quotes around it were saved too, so the shell looks for one program with the name ${value}.`);
  if (isCommand) writeLine(stdout, COMMAND_WARNING);
  return 0;
}

async function cmdUnset(args, context) {
  const { config, stateDir, stdout, isInteractive } = context;
  if (args.length !== 2) throw new UsageError(USAGE_UNSET);
  const [name, key] = args;
  checkName(name);
  const segments = parseSettingKey(key, USAGE_UNSET);
  if (isCommandKey(segments) && !isInteractive) throw commandRefusal("unset", name, key);
  await changeWorkspaceSettings(stateDir, name, (settings) => deletePath(settings, segments, key), { config });
  writeLine(stdout, `Unset ${key} on workspace ${JSON.stringify(name)}.`);
  return 0;
}

async function cmdRemove(args, context) {
  const { stateDir, stdout } = context;
  if (args.length !== 1) throw new UsageError(USAGE_REMOVE);
  const [name] = args;
  checkName(name);
  refuseToLoseCommands(context, name, "remove", name);
  await removeWorkspace(stateDir, name);
  writeLine(stdout, `Removed workspace ${JSON.stringify(name)}. No project files were touched.`);
  return 0;
}

async function cmdWhich(args, context) {
  const { config, stateDir, stdout } = context;
  if (args.length > 1 || (args.length === 1 && args[0].startsWith("-") && args[0] !== "-")) {
    throw new UsageError(USAGE_WHICH);
  }
  const dir = args.length ? args[0] : process.cwd();
  const resolved = resolveWorkspace(stateDir, config, dir, { isEditing: false });
  if (resolved.problem) throw new Error(resolved.problem);
  if (!resolved.name) throw new Error(`No workspace covers ${dir}.`);
  const workspace = readWorkspacesDetailed(stateDir).workspaces[resolved.name];
  writeLine(stdout, `${resolved.name}${workspace?.path ? `  ${workspace.path}` : ""}`);
  return 0;
}

function parsePositiveInteger(value, usage) {
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) < 1) throw new UsageError(usage);
  return Number(value);
}

function parseTimeout(value, usage) {
  if (typeof value !== "string" || !value.trim()) throw new UsageError(usage);
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_SEC) throw new UsageError(usage);
  return seconds;
}

async function cmdRun(args, context) {
  const { config, stateDir, stdout, stderr, stdin, ask, signal } = context;
  let edit = false;
  let json = false;
  let all = false;
  let parallel = 3;
  let model;
  let effort;
  let role;
  let timeoutSec;
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--edit") edit = true;
    else if (arg === "--json") json = true;
    else if (arg === "--all") all = true;
    else if (arg === "--parallel") {
      if (index + 1 >= args.length) throw new UsageError(USAGE_RUN);
      parallel = parsePositiveInteger(args[++index], USAGE_RUN);
    } else if (arg === "--model") {
      if (index + 1 >= args.length || !args[index + 1]) throw new UsageError(USAGE_RUN);
      model = args[++index];
    } else if (arg === "--effort") {
      if (index + 1 >= args.length || !args[index + 1]) throw new UsageError(USAGE_RUN);
      effort = args[++index];
    } else if (arg === "--role") {
      if (index + 1 >= args.length || !ROLES.includes(args[index + 1])) {
        throw new UsageError(`${USAGE_RUN}\nRole must be one of: ${ROLES.join(", ")}.`);
      }
      role = args[++index];
    } else if (arg === "--timeout") {
      if (index + 1 >= args.length) throw new UsageError(USAGE_RUN);
      timeoutSec = parseTimeout(args[++index], USAGE_RUN);
    } else if (arg.startsWith("--")) {
      throw new UsageError(USAGE_RUN);
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(USAGE_RUN);
    } else {
      positionals.push(arg);
    }
  }
  let targetSpec;
  let agentName;
  let promptArg;
  if (all) {
    if (positionals.length !== 2) throw new UsageError(USAGE_RUN);
    [agentName, promptArg] = positionals;
  } else {
    if (positionals.length !== 3) throw new UsageError(USAGE_RUN);
    [targetSpec, agentName, promptArg] = positionals;
  }
  if (!agentName || agentName.startsWith("-")) throw new UsageError(USAGE_RUN);
  let names;
  if (all) {
    const state = readWorkspacesDetailed(stateDir);
    if (state.fileProblem) throw new Error(state.fileProblem);
    names = Object.keys(state.workspaces).sort();
    for (const problem of state.problems) writeLine(stderr, problem);
    if (!names.length) throw new Error(state.problems[0] ?? "No workspaces are saved.");
  } else {
    names = targetSpec.split(",").map((name) => name.trim());
    if (!names.length || names.some((name) => !name)) throw new UsageError(USAGE_RUN);
  }
  const prompt = promptArg === "-" ? await readStdinText(stdin) : promptArg;
  const options = { prompt, readOnly: !edit, parallel, stateDir, signal };
  if (model !== undefined) options.model = model;
  if (effort !== undefined) options.effort = effort;
  if (role !== undefined) options.role = role;
  if (timeoutSec !== undefined) options.timeoutSec = timeoutSec;
  if (ask !== undefined) options.ask = ask;
  const results = await askWorkspaces(config, names, agentName, options);
  if (json) stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  else writeLine(stdout, formatWorkspaceAnswers(results));
  return results.some((result) => result.error !== undefined) ? 1 : 0;
}

/** The `workspaces` command. `args` are the words after it. */
export async function workspacesCommand(args, {
  config, stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT,
  stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, ask, signal,
  isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  try {
    const cfg = config ?? loadConfig();
    const context = { config: cfg, stateDir, stdout, stderr, stdin, ask, signal, isInteractive };
    const [command, ...rest] = Array.isArray(args) ? args : [];
    if (command === "list") return await cmdList(rest, context);
    if (command === "show") return await cmdShow(rest, context);
    if (command === "add") return await cmdAdd(rest, context);
    if (command === "set") return await cmdSet(rest, context);
    if (command === "unset") return await cmdUnset(rest, context);
    if (command === "remove") return await cmdRemove(rest, context);
    if (command === "which") return await cmdWhich(rest, context);
    if (command === "run") return await cmdRun(rest, context);
    throw new UsageError(USAGE_BASE);
  } catch (error) {
    if (error instanceof UsageError) {
      writeLine(stderr, error.message);
      return 2;
    }
    writeLine(stderr, error?.message ?? String(error));
    return 1;
  }
}
