// The `remotes` CLI command, callable without child processes. Returns an exit code:
// 0 ok, 1 failed, 2 wrong usage. Nothing here calls process.exit.
import { evaluateActionGates, evaluateDelegationPolicy, resolveApproval } from "../delegation/policy.js";
import { ROLES } from "../harness-hub/protocol.js";
import { helperRole } from "../helper-role.js";
import { readStdinText } from "../stdin-text.js";
import { askRemote, checkRemote, cleanErrorText } from "./call.js";
import { askArgs } from "./command.js";
import { formatRemotes, remoteAnswer } from "./present.js";
import { folderError, readRemotes, removeRemote, saveRemote } from "./store.js";

const LIST_USAGE = "Usage: agent-hub remotes list [--json]";
const ADD_USAGE = "Usage: agent-hub remotes add NAME (--ssh HOST [--port N] | --wsl DISTRIBUTION | --docker CONTAINER [--engine podman]) --folder DIR [--command C] [--description T]";
const REMOVE_USAGE = "Usage: agent-hub remotes remove NAME";
const TEST_USAGE = "Usage: agent-hub remotes test NAME";
const ASK_USAGE = 'Usage: agent-hub remotes ask NAME AGENT "<prompt>"|- [--edit] [--folder DIR] [--model M] [--effort E] [--role R] [--skills a,b] [--timeout S]';
const ROOT_USAGE = "Usage: agent-hub remotes <list|add|remove|test|ask> ...";

const MAX_PROMPT_BYTES = 10 * 1024 * 1024;

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function usage(stream, text) {
  writeLine(stream, text);
  return 2;
}

function stripTrailingSlash(value) {
  if (value === "/") return "/";
  if (/^[A-Za-z]:\/$/.test(value)) return value;
  return value.replace(/\/+$/, "");
}

function isFolderInside(base, candidate) {
  const cleanBase = stripTrailingSlash(base);
  const cleanCandidate = stripTrailingSlash(candidate);
  if (cleanBase === "/") return cleanCandidate.startsWith("/");
  if (/^[A-Za-z]:\/$/.test(cleanBase)) {
    return cleanCandidate.toLowerCase().startsWith(cleanBase.toLowerCase());
  }
  const windows = /^[A-Za-z]:\//.test(cleanBase);
  const a = windows ? cleanBase.toLowerCase() : cleanBase;
  const b = windows ? cleanCandidate.toLowerCase() : cleanCandidate;
  return b === a || b.startsWith(`${a}/`);
}

function folderOverrideProblem(base, candidate) {
  if (typeof candidate !== "string" || candidate.includes("..")) {
    return '--folder must be the remote\'s folder or below it, without "..".';
  }
  const tokenProblem = folderError(candidate, "--folder");
  if (tokenProblem) return tokenProblem;
  if (!isFolderInside(base, candidate)) {
    return `--folder must be the remote's folder (${base}) or below it.`;
  }
  return undefined;
}

function loadRemote(stateDir, name, stderr) {
  const result = readRemotes(stateDir);
  if (Object.hasOwn(result.remotes, name)) return result.remotes[name];
  for (const problem of result.problems) writeLine(stderr, problem);
  writeLine(stderr, `Remote "${name}" is not configured.`);
  return undefined;
}

function askDeps(deps) {
  const out = {};
  if (deps?.spawn) out.spawn = deps.spawn;
  if (deps?.env) out.env = deps.env;
  return out;
}

async function runList(extra, { stateDir, stdout, stderr }) {
  let json = false;
  for (const arg of extra) {
    if (arg === "--json") json = true;
    else return usage(stderr, LIST_USAGE);
  }
  const result = readRemotes(stateDir);
  if (json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else writeLine(stdout, formatRemotes(result.remotes));
  for (const problem of result.problems) writeLine(stderr, problem);
  return result.problems.length > 0 ? 1 : 0;
}

const ADD_VALUE_FLAGS = new Set(["ssh", "port", "wsl", "docker", "engine", "folder", "command", "description"]);

async function runAdd(extra, { stateDir, stdout, stderr }) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const flag = arg.slice(2);
    if (!ADD_VALUE_FLAGS.has(flag) || index + 1 >= extra.length || extra[index + 1].startsWith("--")) {
      return usage(stderr, ADD_USAGE);
    }
    const value = extra[++index];
    if (flag === "port") {
      if (!/^\d+$/.test(value)) return usage(stderr, ADD_USAGE);
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return usage(stderr, ADD_USAGE);
      flags.port = port;
    } else {
      flags[flag] = value;
    }
  }
  const [name, ...rest] = positionals;
  if (!name || rest.length !== 0) return usage(stderr, ADD_USAGE);
  const targets = ["ssh", "wsl", "docker"].filter((key) => flags[key] !== undefined);
  if (targets.length !== 1 || flags.folder === undefined) return usage(stderr, ADD_USAGE);
  if (flags.port !== undefined && flags.ssh === undefined) return usage(stderr, ADD_USAGE);
  if (flags.engine !== undefined && flags.docker === undefined) return usage(stderr, ADD_USAGE);
  const remote = {};
  if (flags.ssh !== undefined) remote.ssh = flags.ssh;
  else if (flags.wsl !== undefined) remote.wsl = flags.wsl;
  else remote.docker = flags.docker;
  if (flags.port !== undefined) remote.port = flags.port;
  if (flags.engine !== undefined) remote.engine = flags.engine;
  remote.folder = flags.folder;
  if (flags.command !== undefined) remote.command = flags.command;
  if (flags.description !== undefined) remote.description = flags.description;
  try {
    await saveRemote(stateDir, name, remote);
  } catch (error) {
    writeLine(stderr, cleanErrorText(error?.message || String(error)));
    return 1;
  }
  writeLine(stdout, `Saved remote "${name}".`);
  return 0;
}

async function runRemove(extra, { stateDir, stdout, stderr }) {
  if (extra.length !== 1 || extra[0].startsWith("-")) return usage(stderr, REMOVE_USAGE);
  const name = extra[0];
  try {
    const removed = await removeRemote(stateDir, name);
    if (!removed) {
      writeLine(stderr, `Remote "${name}" was not found.`);
      return 1;
    }
  } catch (error) {
    writeLine(stderr, cleanErrorText(error?.message || String(error)));
    return 1;
  }
  writeLine(stdout, `Removed remote "${name}".`);
  return 0;
}

async function runTest(extra, { stateDir, stdout, stderr, deps, signal }) {
  if (extra.length !== 1 || extra[0].startsWith("-")) return usage(stderr, TEST_USAGE);
  const name = extra[0];
  const remote = loadRemote(stateDir, name, stderr);
  if (!remote) return 1;
  const result = await checkRemote(remote, name, {
    ...askDeps(deps),
    ...(deps?.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    signal,
  });
  if (!result.ok) {
    writeLine(stderr, result.error);
    return 1;
  }
  const agents = result.agents.length ? result.agents.join(", ") : "(none)";
  writeLine(stdout, `Remote "${name}" is reachable; callable agents: ${agents}.`);
  return 0;
}

/**
 * Why this hub's own settings do not allow an editing call on a remote, or undefined. The hub over there applies its
 * settings as well, but it cannot know the ones made here.
 */
async function editProblem(config, name, agent, role, askYesNo) {
  const { blocked } = evaluateActionGates(config);
  if (blocked.length > 0) {
    return `approvalGates keeps helpers from these actions: ${blocked.join(", ")}. That cannot be ensured on a remote, so ask without --edit.`;
  }
  const policy = evaluateDelegationPolicy(config, { role });
  const approved = policy.decision === "confirm" && askYesNo !== undefined
    && await askYesNo(`Approve editing call to ${agent} on ${name} as ${role}? [y/N] `);
  const gate = resolveApproval({ policy, interactive: askYesNo !== undefined, approved });
  return gate.allowed ? undefined : `${gate.reasonCode}: ${gate.message}`;
}

const ASK_VALUE_FLAGS = new Set(["folder", "model", "effort", "role", "skills", "timeout"]);

async function runAsk(extra, { config, stateDir, stdout, stderr, stdin, deps, signal, askYesNo }) {
  const positionals = [];
  const flags = {};
  let edit = false;
  for (let index = 0; index < extra.length; index += 1) {
    const arg = extra[index];
    if (arg === "--edit") {
      edit = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const flag = arg.slice(2);
    if (!ASK_VALUE_FLAGS.has(flag) || index + 1 >= extra.length || extra[index + 1].startsWith("--")) {
      return usage(stderr, ASK_USAGE);
    }
    flags[flag] = extra[++index];
  }
  if (positionals.length !== 3) return usage(stderr, ASK_USAGE);
  const [name, agent, promptArg] = positionals;
  const prompt = promptArg === "-"
    ? await readStdinText(stdin, { maxBytes: MAX_PROMPT_BYTES, tooLarge: "The prompt is too large to send to a remote." })
    : promptArg;
  if (!prompt.trim()) return usage(stderr, ASK_USAGE);
  let timeoutSec;
  if (flags.timeout !== undefined) {
    timeoutSec = Number(flags.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > 5400) {
      writeLine(stderr, "Invalid --timeout: use a number greater than 0 and at most 5400.");
      return 2;
    }
  }
  let role;
  if (flags.role !== undefined) {
    role = flags.role;
    if (!ROLES.includes(role)) {
      writeLine(stderr, `Invalid --role ${JSON.stringify(role)}. Choose one of: ${ROLES.join(", ")}.`);
      return 2;
    }
  }
  let skills;
  if (flags.skills !== undefined) {
    skills = flags.skills.split(",").map((skill) => skill.trim());
    if (skills.some((skill) => !skill)) {
      writeLine(stderr, "Invalid --skills: use comma-separated skill names.");
      return 2;
    }
  }
  const remote = loadRemote(stateDir, name, stderr);
  if (!remote) return 1;
  let folder = remote.folder;
  if (flags.folder !== undefined) {
    const problem = folderOverrideProblem(remote.folder, flags.folder);
    if (problem) {
      writeLine(stderr, problem);
      return 2;
    }
    folder = flags.folder;
  }
  const askOptions = { readOnly: !edit, folder };
  if (flags.model !== undefined) askOptions.model = flags.model;
  if (flags.effort !== undefined) askOptions.effort = flags.effort;
  if (role !== undefined) askOptions.role = role;
  if (timeoutSec !== undefined) askOptions.timeoutSec = timeoutSec;
  if (skills !== undefined) askOptions.skills = skills;
  try {
    askArgs(agent, askOptions);
  } catch (error) {
    writeLine(stderr, cleanErrorText(error?.message || String(error)));
    return 2;
  }
  if (edit) {
    const problem = await editProblem(config, name, agent, helperRole({ role, prompt, readOnly: false }), askYesNo);
    if (problem) {
      writeLine(stderr, problem);
      return 1;
    }
  }
  let answer;
  try {
    answer = await askRemote(remote, name, agent, { ...askDeps(deps), prompt, signal, ...askOptions });
  } catch (error) {
    writeLine(stderr, cleanErrorText(error?.message || String(error)));
    return 1;
  }
  writeLine(stdout, remoteAnswer(name, agent, answer));
  return 0;
}

/** The `remotes` command. `args` are the words after it. `askYesNo` is left out where nobody can answer. */
export async function remotesCommand(args, options = {}) {
  const {
    config, stateDir, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, deps = {}, signal, askYesNo,
  } = options;
  const words = Array.isArray(args) ? args : [];
  const [command, ...extra] = words;
  const context = { config, stateDir, stdout, stderr, stdin, deps, signal, askYesNo };
  try {
    if (command === "list") return await runList(extra, context);
    if (command === "add") return await runAdd(extra, context);
    if (command === "remove") return await runRemove(extra, context);
    if (command === "test") return await runTest(extra, context);
    if (command === "ask") return await runAsk(extra, context);
    return usage(stderr, ROOT_USAGE);
  } catch (error) {
    writeLine(stderr, cleanErrorText(error?.message || String(error)));
    return 1;
  }
}
