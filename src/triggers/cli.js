// The `triggers` CLI command: list, add, remove, enable, disable and test. `agent-hub serve` runs them.
// Returns the exit code (0 ok, 1 failed, 2 wrong usage) and never calls process.exit.
import { readStdinText } from "../stdin-text.js";
import { createWorkQueue } from "../work-queue/store.js";
import { createTriggerEngine, kindOf } from "./engine.js";
import { nextRun, parseSchedule } from "./schedule.js";
import {
  readTriggers,
  readTriggerStates,
  removeTrigger,
  saveTrigger,
  setTriggerEnabled,
  triggerError,
} from "./store.js";

const ROOT_USAGE = "Usage: agent-hub triggers <list|add|remove|enable|disable|test> ...";
const LIST_USAGE = "Usage: agent-hub triggers list [--json]";
const ADD_USAGE = "Usage: agent-hub triggers add NAME --task TEXT|- (--schedule S [--catch-up] | --files P... --folder DIR [--settle S] | --branch B --folder DIR | --webhook ENV_VAR [--events a,b]) [--agent A] [--model M] [--effort E] [--role R] [--timeout S]";
const REMOVE_USAGE = "Usage: agent-hub triggers remove NAME";
const ENABLE_USAGE = "Usage: agent-hub triggers enable NAME";
const DISABLE_USAGE = "Usage: agent-hub triggers disable NAME";
const TEST_USAGE = "Usage: agent-hub triggers test NAME";
const ALL_USAGE = [ROOT_USAGE, LIST_USAGE, ADD_USAGE, REMOVE_USAGE, ENABLE_USAGE, DISABLE_USAGE, TEST_USAGE];

class UsageError extends Error {
  constructor(detail, usage) {
    super(detail ? `${detail}\n${usage}` : usage);
    this.name = "UsageError";
  }
}

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function cleanLine(value, max = 200) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max);
}

function formatTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  // Local time, as in the schedules themselves.
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  const two = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function describeWhen(trigger) {
  const when = trigger.when ?? {};
  if (kindOf(trigger) === "schedule") {
    const catchUp = trigger.catchUp === true ? " (catch up missed times)" : "";
    return `schedule ${cleanLine(when.schedule, 200)}${catchUp}`;
  }
  if (kindOf(trigger) === "files") {
    const settle = when.settleSec === undefined ? "" : `, settle ${when.settleSec}s`;
    return `files ${(when.files ?? []).map((item) => cleanLine(item, 200)).join(", ")} in ${cleanLine(trigger.folder, 300)}${settle}`;
  }
  if (kindOf(trigger) === "git") return `git branch ${cleanLine(when.branch, 200)} in ${cleanLine(trigger.folder, 300)}`;
  if (kindOf(trigger) === "webhook") {
    const events = Array.isArray(when.webhook?.events) ? ` events ${when.webhook.events.join(",")}` : "";
    return `webhook from ${cleanLine(when.webhook?.secretEnv, 128)}${events}`;
  }
  return "unknown";
}

function nextRunFor(trigger, nowMs) {
  if (trigger.enabled !== true || kindOf(trigger) !== "schedule") return undefined;
  const parsed = parseSchedule(trigger.when.schedule);
  if (parsed instanceof Error) return undefined;
  try {
    return nextRun(parsed, nowMs);
  } catch {
    return undefined;
  }
}

function formatList({ triggers, problems }, { json, stateDir, nowMs, stdout }) {
  const { states, problems: stateProblems } = readTriggerStates(stateDir);
  const allProblems = [...problems, ...stateProblems];
  const names = Object.keys(triggers).sort();
  const records = {};
  for (const name of names) {
    const trigger = triggers[name];
    const state = states[name] ?? {};
    const next = nextRunFor(trigger, nowMs);
    records[name] = {
      ...trigger,
      kind: kindOf(trigger),
      nextRun: next ?? null,
      nextRunAt: next === undefined ? null : formatTime(next),
      lastRun: state.lastFiredAt ?? null,
      lastRunAt: formatTime(state.lastFiredAt) || null,
      lastJobId: state.lastJobId ?? null,
      lastError: state.lastError ?? null,
    };
  }
  if (json) {
    stdout.write(`${JSON.stringify({ triggers: records, problems: allProblems }, null, 2)}\n`);
    return allProblems;
  }
  if (names.length === 0) {
    writeLine(stdout, "No triggers configured.");
    return allProblems;
  }
  const lines = [];
  for (const name of names) {
    const record = records[name];
    lines.push(`${name} [${record.enabled ? "enabled" : "disabled"}] ${describeWhen(record)}`);
    if (record.nextRun !== null) lines.push(`  next run: ${record.nextRunAt}`);
    else if (!record.enabled) lines.push("  next run: disabled");
    else if (record.kind === "files") lines.push("  next run: on file change");
    else if (record.kind === "git") lines.push(`  next run: on branch move (${cleanLine(record.when.branch, 200)})`);
    else if (record.kind === "webhook") lines.push("  next run: on webhook");
    else lines.push("  next run: none");
    lines.push(`  last run: ${record.lastRunAt ?? "never"}`);
    if (record.lastJobId !== null) lines.push(`  last job: ${cleanLine(record.lastJobId, 100)}`);
    if (record.lastError !== null) lines.push(`  last error: ${cleanLine(record.lastError, 300)}`);
  }
  writeLine(stdout, lines.join("\n"));
  return allProblems;
}

function parseAddTokens(tokens, usage) {
  const options = { files: [] };
  const positionals = [];
  const valueFlags = new Set([
    "task", "schedule", "folder", "settle", "branch", "webhook", "events",
    "agent", "model", "effort", "role", "timeout",
  ]);
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = tokens[index];
    if (typeof raw !== "string") throw new UsageError("Arguments must be text.", usage);
    if (raw === "--") {
      positionals.push(...tokens.slice(index + 1));
      break;
    }
    if (!raw.startsWith("--")) {
      positionals.push(raw);
      continue;
    }
    const equals = raw.indexOf("=");
    const flag = equals === -1 ? raw.slice(2) : raw.slice(2, equals);
    if (flag === "files") {
      if (equals !== -1) {
        const value = raw.slice(equals + 1);
        if (!value) throw new UsageError("--files needs a pattern.", usage);
        options.files.push(value);
      } else {
        let values = 0;
        while (index + 1 < tokens.length && !(typeof tokens[index + 1] === "string" && tokens[index + 1].startsWith("--"))) {
          index += 1;
          options.files.push(tokens[index]);
          values += 1;
        }
        if (values === 0) throw new UsageError("--files needs at least one pattern.", usage);
      }
      continue;
    }
    if (flag === "alibaba") {
      if (equals !== -1) throw new UsageError("--alibaba does not take a value.", usage);
      options.alibaba = true;
      continue;
    }
    if (flag === "catch-up") {
      if (equals !== -1) throw new UsageError("--catch-up does not take a value.", usage);
      options.catchUp = true;
      continue;
    }
    if (!valueFlags.has(flag)) throw new UsageError(`Unknown option --${cleanLine(flag, 60)}.`, usage);
    let value;
    if (equals !== -1) {
      value = raw.slice(equals + 1);
    } else {
      index += 1;
      if (index >= tokens.length) throw new UsageError(`--${flag} needs a value.`, usage);
      value = tokens[index];
    }
    options[flag] = value;
  }
  return { options, positionals };
}

async function runAdd(tokens, { stateDir, stdout, stderr, stdin }) {
  const { options, positionals } = parseAddTokens(tokens, ADD_USAGE);
  if (positionals.length !== 1) throw new UsageError("add needs one trigger name.", ADD_USAGE);
  const name = positionals[0];
  if (options.task === undefined) throw new UsageError("add needs --task TEXT or --task -.", ADD_USAGE);
  let task = options.task;
  if (task === "-") task = await readStdinText(stdin);
  const kinds = [];
  if (options.schedule !== undefined) kinds.push("schedule");
  if (options.files.length > 0) kinds.push("files");
  if (options.branch !== undefined) kinds.push("git");
  if (options.webhook !== undefined) kinds.push("webhook");
  if (kinds.length !== 1) {
    throw new UsageError("add needs exactly one of --schedule, --files, --branch or --webhook.", ADD_USAGE);
  }
  if (options.events !== undefined && kinds[0] !== "webhook") {
    throw new UsageError("--events can only be used with --webhook.", ADD_USAGE);
  }
  if (options.settle !== undefined && kinds[0] !== "files") {
    throw new UsageError("--settle can only be used with --files.", ADD_USAGE);
  }
  const trigger = { enabled: true, when: {}, task };
  if (kinds[0] === "schedule") {
    trigger.when = { schedule: options.schedule };
  } else if (kinds[0] === "files") {
    trigger.when = { files: options.files };
    if (options.settle !== undefined) {
      const settle = Number(options.settle);
      if (!Number.isFinite(settle)) throw new UsageError("--settle needs a number.", ADD_USAGE);
      trigger.when.settleSec = settle;
    }
  } else if (kinds[0] === "git") {
    trigger.when = { git: "branch", branch: options.branch };
  } else {
    trigger.when = { webhook: { secretEnv: options.webhook } };
    if (options.events !== undefined) {
      trigger.when.webhook.events = options.events.split(",").map((item) => item.trim()).filter(Boolean);
    }
  }
  if (options.folder !== undefined) trigger.folder = options.folder;
  if (options.agent !== undefined) trigger.agent = options.agent;
  if (options.model !== undefined) trigger.model = options.model;
  if (options.effort !== undefined) trigger.effort = options.effort;
  if (options.role !== undefined) trigger.role = options.role;
  if (options.alibaba !== undefined) trigger.alibaba = options.alibaba;
  if (options.catchUp !== undefined) trigger.catchUp = true;
  if (options.timeout !== undefined) {
    const timeout = Number(options.timeout);
    if (!Number.isFinite(timeout)) throw new UsageError("--timeout needs a number.", ADD_USAGE);
    trigger.timeoutSec = timeout;
  }
  const validation = triggerError(name, trigger);
  if (validation) throw new UsageError(validation, ADD_USAGE);
  try {
    await saveTrigger(stateDir, name, trigger);
  } catch (error) {
    writeLine(stderr, cleanLine(error?.message ?? error, 500));
    return 1;
  }
  writeLine(stdout, `Saved trigger "${name}".`);
  return 0;
}

async function runList(tokens, { stateDir, stdout, stderr, nowMs }) {
  let json = false;
  for (const token of tokens) {
    if (token === "--json") json = true;
    else throw new UsageError(`Unknown list option ${JSON.stringify(cleanLine(token, 60))}.`, LIST_USAGE);
  }
  const result = readTriggers(stateDir);
  const problems = formatList(result, { json, stateDir, nowMs, stdout });
  if (!json) {
    for (const problem of problems) writeLine(stderr, problem);
  }
  return problems.length > 0 ? 1 : 0;
}

function runNameOnly(tokens, usage) {
  if (tokens.length !== 1 || tokens[0].startsWith("-")) throw new UsageError("This command needs one trigger name.", usage);
  return tokens[0];
}

async function runTest(name, context) {
  const { stateDir, stdout, stderr, now, env } = context;
  let queue;
  try {
    queue = createWorkQueue({ stateDir, now });
  } catch (error) {
    writeLine(stderr, cleanLine(error?.message ?? error, 500));
    return 1;
  }
  const engine = createTriggerEngine({ stateDir, queue, now, env, log: (line) => writeLine(stderr, cleanLine(line, 500)) });
  const result = await engine.fire(name, { type: "test" });
  if (result.fired) {
    writeLine(stdout, `Fired trigger "${name}" (job ${result.job}).`);
    return 0;
  }
  if (result.reason === "unknown") writeLine(stderr, `Trigger "${name}" was not found.`);
  else if (result.reason === "disabled") writeLine(stderr, `Trigger "${name}" is disabled.`);
  else if (result.reason === "unfinished") writeLine(stderr, `Trigger "${name}" did not fire: its last job ${result.job} is still open.`);
  else if (result.reason === "limit") writeLine(stderr, `Trigger "${name}" did not fire: its hourly limit was reached.`);
  else writeLine(stderr, `Trigger "${name}" did not fire: ${cleanLine(result.error ?? result.reason, 300)}`);
  return 1;
}

/** Run the `triggers` command. `args` are the words after it; resolves to the exit code. */
export async function triggersCommand(args, {
  stateDir,
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  now = Date.now,
  env = process.env,
} = {}) {
  const tokens = Array.isArray(args) ? args : [];
  const [command, ...extra] = tokens;
  const clock = () => now();
  try {
    switch (command) {
      case "list":
        return await runList(extra, { stateDir, stdout, stderr, nowMs: clock() });
      case "add":
        return await runAdd(extra, { stateDir, stdout, stderr, stdin });
      case "remove": {
        const name = runNameOnly(extra, REMOVE_USAGE);
        let removed;
        try {
          removed = await removeTrigger(stateDir, name);
        } catch (error) {
          writeLine(stderr, cleanLine(error?.message ?? error, 500));
          return 1;
        }
        if (!removed) {
          writeLine(stderr, `Trigger "${name}" was not found.`);
          return 1;
        }
        writeLine(stdout, `Removed trigger "${name}".`);
        return 0;
      }
      case "enable":
      case "disable": {
        const name = runNameOnly(extra, command === "enable" ? ENABLE_USAGE : DISABLE_USAGE);
        try {
          await setTriggerEnabled(stateDir, name, command === "enable");
        } catch (error) {
          writeLine(stderr, cleanLine(error?.message ?? error, 500));
          return 1;
        }
        writeLine(stdout, `${command === "enable" ? "Enabled" : "Disabled"} trigger "${name}".`);
        return 0;
      }
      case "test": {
        const name = runNameOnly(extra, TEST_USAGE);
        return await runTest(name, { stateDir, stdout, stderr, now, env });
      }
      case undefined:
      case "help":
      case "--help":
      case "-h":
        for (const line of ALL_USAGE) writeLine(stderr, line);
        return 2;
      default:
        writeLine(stderr, `Unknown command ${JSON.stringify(cleanLine(command, 60))}.`);
        writeLine(stderr, ROOT_USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      writeLine(stderr, cleanLine(error.message, 1000));
      return 2;
    }
    writeLine(stderr, cleanLine(error?.message ?? error, 500));
    return 1;
  }
}
