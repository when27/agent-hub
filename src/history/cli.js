// The `history` CLI command. Returns an exit code (0 ok, 1 failed, 2 wrong usage) and never calls
// process.exit. All output goes through the injected streams and has control characters stripped.
import { applyUndo, blobPath, planUndo } from "./checkpoints.js";
import {
  clean, compareRuns, formatComparison, formatRun, formatRuns, formatTree, shortLine,
} from "./compare.js";
import {
  historyPaths, readHistorySettings, saveHistorySettings,
} from "./settings.js";
import { createHistory } from "./store.js";
import { takeEditLock } from "../locks.js";

const BLOCK_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

const USAGE = Object.freeze([
  "Usage: agent-hub history <command> [options]",
  "Commands: on [--no-checkpoints], off, status, list [--agent A] [--here] [--tree] [--json]",
  "  show ID [--json], compare ID ID [--json]",
  "  replay ID [--agent A] [--model M] [--effort E] [--read-only] [--edit]",
  "  undo ID --dry-run|--apply [--force], remove ID|--all [--yes]",
]);

const USAGE_ON = "Usage: agent-hub history on [--no-checkpoints]";
const USAGE_OFF = "Usage: agent-hub history off";
const USAGE_STATUS = "Usage: agent-hub history status";
const USAGE_LIST = "Usage: agent-hub history list [--agent A] [--here] [--tree] [--json]";
const USAGE_SHOW = "Usage: agent-hub history show ID [--json]";
const USAGE_COMPARE = "Usage: agent-hub history compare ID ID [--json]";
const USAGE_REPLAY = "Usage: agent-hub history replay ID [--agent A] [--model M] [--effort E] [--read-only] [--edit]";
const USAGE_UNDO = "Usage: agent-hub history undo ID --dry-run|--apply [--force]";
const USAGE_REMOVE = "Usage: agent-hub history remove ID|--all [--yes]";

function cleanBlock(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").replace(BLOCK_CONTROL, "").replace(/\t/g, "  ");
}

function writeLine(stream, text) {
  stream.write(`${String(text).replace(/\r\n?/g, "\n")}\n`);
}

function usageFail(stderr, error, usage) {
  if (error) writeLine(stderr, error);
  writeLine(stderr, usage);
  return 2;
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

function parseOptions(args, valueFlags, booleanFlags) {
  const values = {};
  const booleans = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (booleanFlags.includes(arg)) {
      booleans[arg] = true;
    } else if (valueFlags.includes(arg)) {
      const value = args[i + 1];
      if (value === undefined || value === "") return { error: `${arg} needs a value.` };
      values[arg] = value;
      i += 1;
    } else if (typeof arg === "string" && arg.startsWith("-")) {
      return { error: `Unknown option ${arg}.` };
    } else {
      positionals.push(arg);
    }
  }
  return { values, booleans, positionals };
}

/** Terminal text for a plan from planUndo. */
export function formatUndoPlan(plan) {
  if (!plan || typeof plan !== "object" || !plan.ok) {
    return `Cannot undo: ${shortLine(plan?.reason ?? "no undo plan")}`;
  }
  if (!Array.isArray(plan.items) || plan.items.length === 0) return "No checked changes to undo.";
  return plan.items.map((item) => {
    const reason = item.reason ? `  (${shortLine(item.reason, 100)})` : "";
    const oldName = item.from ? `  (was named ${clean(item.from)})` : "";
    return `${clean(item.action).padEnd(9)} ${clean(item.path)}${oldName}${reason}`;
  }).join("\n");
}

/** Terminal text for the result from applyUndo. */
export function formatUndoResult(result) {
  if (!result || typeof result !== "object") return "Undo failed: no result.";
  const lines = (result.results ?? []).map((item) => {
    const reason = item.reason ? `  (${shortLine(item.reason, 120)})` : "";
    return `${clean(item.status).padEnd(8)} ${clean(item.action)} ${clean(item.path)}${reason}`;
  });
  if (result.ok) {
    lines.push(`Undo complete: ${(result.done ?? []).length} file(s) restored or removed.`);
  } else {
    lines.push(`Undo incomplete: ${shortLine(result.reason ?? `${(result.left ?? []).length} file(s) left undone`, 200)}`);
  }
  return lines.join("\n");
}

function writeJson(stdout, value) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function runOn(args, { stateDir, stdout, stderr }) {
  const parsed = parseOptions(args, [], ["--no-checkpoints"]);
  if (parsed.error || parsed.positionals.length > 0 || args.length > 1) {
    return usageFail(stderr, parsed.error, USAGE_ON);
  }
  const checkpoints = parsed.booleans["--no-checkpoints"] !== true;
  const settings = saveHistorySettings(stateDir, { enabled: true, checkpoints });
  const root = historyPaths(stateDir).root;
  const stored = settings.checkpoints
    ? "Prompts, answers, steps, parsed handoffs and checkpoint copies of changed project files"
    : "Prompts, answers, steps and parsed handoffs, without checkpoint copies of project files";
  writeLine(stdout, `History is on. ${stored} are stored under ${clean(root)}.`);
  return 0;
}

/** Deletes the copies of files that no stored run needs, and says so when some have to stay for now. */
async function removeUnusedCopies(history, { stdout, stderr }) {
  try {
    const { keptCopies } = await history.prune({ copiesOnly: true });
    if (keptCopies > 0) {
      writeLine(stdout, "Copies of files from the last two hours stay for now, because a call is running that may need them. Run history off after it ends to delete them; with history on, the hub does it later by itself.");
    }
  } catch (error) {
    writeLine(stderr, `Could not remove unused copies: ${shortLine(errorMessage(error), 200)}`);
  }
}

async function runOff(args, { stateDir, stdout, stderr }) {
  if (args.length > 0) {
    return usageFail(stderr, undefined, USAGE_OFF);
  }
  saveHistorySettings(stateDir, { enabled: false });
  writeLine(stdout, `History is off. Stored runs and the copies they use stay under ${clean(historyPaths(stateDir).root)} until you remove them.`);
  await removeUnusedCopies(createHistory({ stateDir }), { stdout, stderr });
  return 0;
}

async function runStatus(args, { stateDir, stdout, stderr }) {
  if (args.length > 0) {
    return usageFail(stderr, undefined, USAGE_STATUS);
  }
  const settings = readHistorySettings(stateDir);
  const usage = await createHistory({ stateDir }).usage();
  const kb = (bytes) => `${Math.round(bytes / 102.4) / 10} KiB`;
  writeLine(stdout, `History: ${settings.enabled ? "on" : "off"}`);
  writeLine(stdout, `Checkpoints: ${settings.checkpoints ? "on" : "off"}`);
  writeLine(stdout, `Limits: maxRuns ${settings.maxRuns}, maxMegabytes ${settings.maxMegabytes}`);
  writeLine(stdout, `Stored: ${usage.runs} run(s) (${kb(usage.runBytes)}), ${usage.blobs} cop(ies) (${kb(usage.blobBytes)})`);
  writeLine(stdout, `Folder: ${clean(historyPaths(stateDir).root)}`);
  return 0;
}

function runList(args, { stateDir, cwd, stdout, stderr }) {
  const parsed = parseOptions(args, ["--agent"], ["--here", "--tree", "--json"]);
  if (parsed.error || parsed.positionals.length > 0) {
    return usageFail(stderr, parsed.error, USAGE_LIST);
  }
  const history = createHistory({ stateDir });
  const runs = history.listRuns({
    agent: parsed.values["--agent"],
    folder: parsed.booleans["--here"] ? cwd : undefined,
  });
  if (parsed.booleans["--json"]) {
    writeJson(stdout, runs);
  } else if (parsed.booleans["--tree"]) {
    writeLine(stdout, formatTree(runs));
  } else {
    writeLine(stdout, formatRuns(runs));
  }
  return 0;
}

function readRunOrReport(history, id, stderr) {
  try {
    const run = history.readRun(id);
    if (!run) {
      writeLine(stderr, `Run not found: ${clean(id)}`);
      return undefined;
    }
    return run;
  } catch (error) {
    writeLine(stderr, clean(errorMessage(error)));
    return undefined;
  }
}

function runShow(args, { stateDir, stdout, stderr }) {
  const parsed = parseOptions(args, [], ["--json"]);
  if (parsed.error || parsed.positionals.length !== 1) {
    return usageFail(stderr, parsed.error, USAGE_SHOW);
  }
  const run = readRunOrReport(createHistory({ stateDir }), parsed.positionals[0], stderr);
  if (!run) return 1;
  if (parsed.booleans["--json"]) writeJson(stdout, run);
  else {
    writeLine(stdout, formatRun(run));
    if (run.prompt) writeLine(stdout, `\nPrompt:\n${cleanBlock(run.prompt)}`);
    if (run.answer) writeLine(stdout, `\nAnswer:\n${cleanBlock(run.answer)}`);
  }
  return 0;
}

function runCompare(args, { stateDir, stdout, stderr }) {
  const parsed = parseOptions(args, [], ["--json"]);
  if (parsed.error || parsed.positionals.length !== 2) {
    return usageFail(stderr, parsed.error, USAGE_COMPARE);
  }
  const history = createHistory({ stateDir });
  const a = readRunOrReport(history, parsed.positionals[0], stderr);
  if (!a) return 1;
  const b = readRunOrReport(history, parsed.positionals[1], stderr);
  if (!b) return 1;
  const result = compareRuns(a, b);
  if (parsed.booleans["--json"]) writeJson(stdout, result);
  else writeLine(stdout, formatComparison(result));
  return 0;
}

async function runReplay(args, { config, stateDir, stdout, stderr, ask }) {
  const parsed = parseOptions(args, ["--agent", "--model", "--effort"], ["--read-only", "--edit"]);
  if (parsed.error || parsed.positionals.length !== 1) {
    return usageFail(stderr, parsed.error, USAGE_REPLAY);
  }
  if (parsed.booleans["--read-only"] && parsed.booleans["--edit"]) {
    return usageFail(stderr, "Choose either --read-only or --edit.", USAGE_REPLAY);
  }
  const run = readRunOrReport(createHistory({ stateDir }), parsed.positionals[0], stderr);
  if (!run) return 1;
  const agent = parsed.values["--agent"] ?? run.agent;
  if (typeof agent !== "string" || !agent) {
    writeLine(stderr, "The recorded run has no agent to replay with.");
    return 1;
  }
  if (typeof ask !== "function") {
    writeLine(stderr, "Replay needs an ask function in this context.");
    return 1;
  }
  const sameAgent = agent === run.agent;
  const readOnly = parsed.booleans["--read-only"] ? true : (run.readOnly === true ? true : !parsed.booleans["--edit"]);
  const options = {
    prompt: typeof run.prompt === "string" ? run.prompt : "",
    cwd: run.folder,
    fresh: true,
    readOnly,
  };
  if (Array.isArray(run.skills) && run.skills.length > 0) options.skills = run.skills;
  if (Number.isFinite(run.timeoutSec)) options.timeoutSec = run.timeoutSec;
  if (typeof run.role === "string" && run.role) options.role = run.role;
  // The recorded model can be a default that the agent's settings add, or an ID that it does not take as a choice.
  const model = parsed.values["--model"] ?? (sameAgent ? run.asked?.model : undefined);
  const effort = parsed.values["--effort"] ?? (sameAgent ? run.asked?.effort : undefined);
  if (model) options.model = model;
  if (effort) options.effort = effort;
  if (sameAgent) {
    if (typeof run.provider === "string" && run.provider) options.provider = run.provider;
    if (typeof run.profile === "string" && run.profile) options.profile = run.profile;
    if (run.alibaba === true) options.alibaba = true;
  }
  writeLine(stdout, `Replaying run ${clean(run.id)} with ${clean(agent)}${readOnly ? " (read-only)" : ""}.`);
  let answer;
  try {
    answer = await ask(config, agent, options);
  } catch (error) {
    writeLine(stderr, `Replay failed: ${shortLine(errorMessage(error), 300)}`);
    return 1;
  }
  const text = typeof answer === "string" ? answer : answer && typeof answer.text === "string" ? answer.text : "";
  writeLine(stdout, cleanBlock(text));
  return 0;
}

/** Like an editing call: only one may change a folder at a time. */
async function lockFolder(run, { config, stateDir, stderr }) {
  if (config?.editLocks === false) return { release() {} };
  const lock = await takeEditLock({
    lockDir: historyPaths(stateDir).locks, folder: run.folder, info: { caller: "terminal", agent: "history undo", callId: run.id },
  });
  if (lock.release) return lock;
  const { agent, caller, folder, since } = lock.holder;
  writeLine(stderr, clean(`Refused: ${agent} (asked by ${caller}) has been editing ${folder} since ${since}. Try again when it is done.`));
  return undefined;
}

async function runUndo(args, { config, stateDir, stdout, stderr }) {
  const parsed = parseOptions(args, [], ["--dry-run", "--apply", "--force"]);
  if (parsed.error || parsed.positionals.length !== 1) {
    return usageFail(stderr, parsed.error, USAGE_UNDO);
  }
  const dryRun = parsed.booleans["--dry-run"] === true;
  const apply = parsed.booleans["--apply"] === true;
  if (dryRun === apply) {
    return usageFail(stderr, "Choose exactly one of --dry-run and --apply.", USAGE_UNDO);
  }
  const history = createHistory({ stateDir });
  const run = readRunOrReport(history, parsed.positionals[0], stderr);
  if (!run) return 1;
  const lock = apply && typeof run.folder === "string" ? await lockFolder(run, { config, stateDir, stderr }) : { release() {} };
  if (!lock) return 1;
  let result;
  try {
    const plan = planUndo(run, { folder: run.folder });
    if (!plan.ok) {
      writeLine(stderr, formatUndoPlan(plan));
      return 1;
    }
    writeLine(stdout, formatUndoPlan(plan));
    if (dryRun) return 0;
    result = applyUndo(run, plan, { stateDir, force: parsed.booleans["--force"] === true });
  } finally {
    lock.release();
  }
  writeLine(stdout, formatUndoResult(result));
  const replaced = result.results.filter((item) => item.replaced).map((item) => ({ path: item.path, hash: item.replaced }));
  for (const { path, hash } of replaced) {
    writeLine(stdout, `The content of ${clean(path)} that this replaced is kept with the run: ${clean(blobPath(historyPaths(stateDir).blobs, hash))}`);
  }
  if (!result.ok && !replaced.length) return 1;
  if (replaced.length) run.replaced = [...(Array.isArray(run.replaced) ? run.replaced : []), ...replaced];
  if (result.ok) run.checkpoint = { ...run.checkpoint, state: "undone" };
  try {
    await history.saveRun(run);
  } catch (error) {
    writeLine(stderr, `Undo applied, but the run could not be marked undone: ${shortLine(errorMessage(error), 200)}`);
    return 1;
  }
  return result.ok ? 0 : 1;
}

async function runRemove(args, { stateDir, stdout, stderr, askYesNo }) {
  const parsed = parseOptions(args, [], ["--all", "--yes"]);
  if (parsed.error) {
    return usageFail(stderr, parsed.error, USAGE_REMOVE);
  }
  const all = parsed.booleans["--all"] === true;
  const yes = parsed.booleans["--yes"] === true;
  if (all) {
    if (parsed.positionals.length > 0) {
      return usageFail(stderr, undefined, USAGE_REMOVE);
    }
    if (!yes) {
      if (typeof askYesNo !== "function") {
        writeLine(stderr, "Refusing to remove all runs without --yes.");
        return 1;
      }
      let confirmed = false;
      try {
        confirmed = Boolean(await askYesNo(`Remove all recorded runs under ${clean(historyPaths(stateDir).root)}?`));
      } catch (error) {
        writeLine(stderr, `Could not ask for confirmation: ${shortLine(errorMessage(error), 200)}`);
        return 1;
      }
      if (!confirmed) {
        writeLine(stdout, "Cancelled.");
        return 0;
      }
    }
    const history = createHistory({ stateDir });
    let removed = 0;
    try {
      removed = await history.removeAll();
    } catch (error) {
      writeLine(stderr, `Could not remove all runs: ${shortLine(errorMessage(error), 200)}`);
      return 1;
    }
    writeLine(stdout, `Removed ${removed} run(s).`);
    await removeUnusedCopies(history, { stdout, stderr });
    return 0;
  }
  if (parsed.positionals.length !== 1 || yes) {
    return usageFail(stderr, undefined, USAGE_REMOVE);
  }
  const history = createHistory({ stateDir });
  let removed;
  try {
    removed = await history.removeRun(parsed.positionals[0]);
  } catch (error) {
    writeLine(stderr, clean(errorMessage(error)));
    return 1;
  }
  if (!removed) {
    writeLine(stderr, `Run not found: ${clean(parsed.positionals[0])}`);
    return 1;
  }
  writeLine(stdout, `Removed run ${clean(parsed.positionals[0])}.`);
  await removeUnusedCopies(history, { stdout, stderr });
  return 0;
}

/** The `history` command. `args` are the words after it. */
export async function historyCommand(args, context = {}) {
  const {
    config, stateDir, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr,
    ask, askYesNo,
  } = context;
  const words = Array.isArray(args) ? args : [];
  const [command, ...rest] = words;
  try {
    if (!command) {
      for (const line of USAGE) writeLine(stderr, line);
      return 2;
    }
    switch (command) {
      case "on": return await runOn(rest, { stateDir, stdout, stderr });
      case "off": return await runOff(rest, { stateDir, stdout, stderr });
      case "status": return await runStatus(rest, { stateDir, stdout, stderr });
      case "list": return runList(rest, { stateDir, cwd, stdout, stderr });
      case "show": return runShow(rest, { stateDir, stdout, stderr });
      case "compare": return runCompare(rest, { stateDir, stdout, stderr });
      case "replay": return await runReplay(rest, { config, stateDir, stdout, stderr, ask });
      case "undo": return await runUndo(rest, { config, stateDir, stdout, stderr });
      case "remove": return await runRemove(rest, { stateDir, stdout, stderr, askYesNo });
      default:
        writeLine(stderr, `Unknown history command: ${clean(command)}`);
        for (const line of USAGE) writeLine(stderr, line);
        return 2;
    }
  } catch (error) {
    writeLine(stderr, clean(errorMessage(error)));
    return 1;
  }
}
