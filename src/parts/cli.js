// The `agent-hub parts` command: list the runs of parts, drive one to a question or a result, land it and end it.
// Everything goes through RunDriver, so the lock in state/driver decides which chat or terminal drives a run.
import { basename } from "node:path";
import { HUB_ROOT, currentCaller, loadConfig } from "../config.js";
import { changedFiles, rememberCaller } from "./actions.js";
import { openQuestions, stateOf, takesInstruction, wordsFor } from "./next-steps.js";
import { PartsError, describeProject, someOf } from "./repository.js";
import { RunDriver, describeRun, readChain } from "./run.js";
import { listRuns, partsRoot, readRun } from "./store.js";
import { partsServices } from "./tools.js";

const USAGE = "Usage: agent-hub parts [--all] [--json] | run ID [--json] | land ID [--yes] | end ID [--discard]";
const USAGE_LIST = "Usage: agent-hub parts [--all] [--json]";
const USAGE_RUN = "Usage: agent-hub parts run ID [--json]";
const USAGE_LAND = "Usage: agent-hub parts land ID [--yes]";
const USAGE_END = "Usage: agent-hub parts end ID [--discard]";
const POLL_MS = 1000;

class UsageError extends Error {}

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function stateLine(state) {
  const parts = Object.entries(state.parts ?? {}).map(([name, phase]) => `${name}: ${phase}`).join(", ");
  return `${state.run_id}  ${state.state}${parts ? `  ${parts}` : ""}`;
}

function stateKey(state) {
  return JSON.stringify([state.state, state.parts, (state.questions ?? []).map(({ number }) => number)]);
}

function printQuestionLines(state, ctx) {
  for (const question of state.questions ?? []) {
    writeLine(ctx.stdout, `Question ${question.number} (${question.about}): ${question.question}`);
    if (question.findings) writeLine(ctx.stdout, question.findings);
    writeLine(ctx.stdout, `Answer with: ${question.answer_with.join("; ")}`);
  }
}

/** Lines from a stream, with backpressure-free buffering for interactive questions and confirmations. */
function createLineReader(stream, signal) {
  const lines = [];
  const waiting = [];
  let buffer = "", ended = false;
  const deliver = () => {
    while (waiting.length && lines.length) waiting.shift().resolve(lines.shift());
    if (ended) while (waiting.length) waiting.shift().resolve(null);
  };
  const onData = (chunk) => {
    buffer += String(chunk);
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      lines.push(buffer.slice(0, end).replace(/\r$/, ""));
      buffer = buffer.slice(end + 1);
    }
    deliver();
  };
  const onEnd = () => {
    if (buffer) lines.push(buffer.replace(/\r$/, ""));
    buffer = "";
    ended = true;
    deliver();
  };
  const onAbort = () => {
    ended = true;
    lines.length = 0;
    for (const waiter of waiting.splice(0)) waiter.resolve(null);
  };
  stream.on?.("data", onData);
  stream.on?.("end", onEnd);
  stream.on?.("close", onEnd);
  stream.on?.("error", onEnd);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  if (typeof stream.resume === "function") stream.resume();
  return {
    next() {
      if (lines.length) return Promise.resolve(lines.shift());
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiting.push({ resolve }));
    },
    close() {
      stream.off?.("data", onData);
      stream.off?.("end", onEnd);
      stream.off?.("close", onEnd);
      stream.off?.("error", onEnd);
      signal?.removeEventListener("abort", onAbort);
      for (const waiter of waiting.splice(0)) waiter.resolve(null);
      if (typeof stream.pause === "function") stream.pause();
    },
  };
}

function findRunDir(root, id) {
  if (typeof id !== "string" || !id) throw new UsageError(USAGE);
  const found = listRuns(root).find(({ runDir }) => basename(runDir) === id);
  if (!found) throw new PartsError("no_run", `There is no run ${JSON.stringify(id)}.`);
  if (found.problem) throw new PartsError("unreadable_run", found.problem);
  return found.runDir;
}

function parseListArgs(args) {
  let all = false, json = false;
  for (const arg of args) {
    if (arg === "--all") all = true;
    else if (arg === "--json") json = true;
    else throw new UsageError(USAGE_LIST);
  }
  return { all, json };
}

function parseOneId(args, flag, usage) {
  let value = false;
  const positionals = [];
  for (const arg of args) {
    if (arg === flag) value = true;
    else if (arg.startsWith("-")) throw new UsageError(usage);
    else positionals.push(arg);
  }
  if (positionals.length !== 1) throw new UsageError(usage);
  return { id: positionals[0], [flag.slice(2)]: value };
}

async function cmdList(args, ctx) {
  const { all, json } = parseListArgs(args);
  let project;
  if (!all) project = (await describeProject(ctx.cwd)).root;
  const found = listRuns(ctx.root ?? partsRoot()).filter(({ run }) => all || run?.project === project);
  const runs = found.map(({ runDir, run, problem }) => {
    if (problem) return { run_id: basename(runDir), problem };
    try {
      const { chain } = readChain(runDir);
      return { run_id: run.id, started: run.createdAt, project: run.project, state: stateOf(chain), parts: Object.keys(chain.parts) };
    } catch (error) {
      return { run_id: run.id, started: run.createdAt, project: run.project, problem: error.message };
    }
  });
  if (json) {
    ctx.stdout.write(`${JSON.stringify(all ? { runs } : { project, runs }, null, 2)}\n`);
    return runs.some(({ problem }) => problem) ? 1 : 0;
  }
  const problems = runs.filter(({ problem }) => problem);
  for (const { run_id: id, problem } of problems) writeLine(ctx.stderr, `${id}: ${problem}`);
  const ok = runs.filter(({ problem }) => !problem);
  if (!ok.length) {
    if (!problems.length) writeLine(ctx.stdout, all ? "No runs." : "No runs for this project.");
  } else {
    for (const { run_id: id, state, parts } of ok) writeLine(ctx.stdout, `${id}  ${state}  ${parts.join(", ")}`);
  }
  return problems.length ? 1 : 0;
}

function servicesFor(ctx, caller) {
  const more = {};
  if (typeof ctx.runCommand === "function") more.runCommand = ctx.runCommand;
  return partsServices({
    config: ctx.config, stateDir: ctx.stateDir, root: ctx.root, caller,
    ask: ctx.ask, origin: () => ({ harness: "terminal" }),
    ...more,
  });
}

function callerOfRun(runDir) {
  const run = readRun(runDir);
  const stored = typeof run.caller === "string" && run.caller ? run.caller : "";
  return { stored, caller: stored || currentCaller() };
}

async function withCaller(caller, action) {
  const previous = process.env.AGENT_HUB_CALLER;
  if (caller) process.env.AGENT_HUB_CALLER = caller;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = previous;
  }
}

async function waitForNext(driver, ctx, onTick) {
  const news = driver.waitForNews(ctx.signal).then((value) => ({ value }), (error) => ({ error }));
  for (;;) {
    if (ctx.signal?.aborted) return { aborted: true };
    let timer;
    const tick = new Promise((resolve) => { timer = setTimeout(resolve, POLL_MS); });
    const result = await Promise.race([news, tick.then(() => null)]);
    clearTimeout(timer);
    if (result) {
      if (result.error) throw result.error;
      return result;
    }
    await onTick();
  }
}

async function askQuestion(driver, question, state, ctx, reader) {
  const shown = (state.questions ?? []).find(({ number }) => String(number) === String(question.id));
  const words = Object.entries(wordsFor(driver.chain, question));
  writeLine(ctx.stdout, `Question ${question.id}${shown?.about ? ` (${shown.about})` : ""}: ${shown?.question ?? question.text}`);
  if (shown?.findings) writeLine(ctx.stdout, shown.findings);
  words.forEach(([word, meaning], index) => writeLine(ctx.stdout, `  ${index + 1}) ${word} — ${meaning}`));
  if (takesInstruction(question)) writeLine(ctx.stdout, "  or an instruction in your own words");
  for (;;) {
    ctx.stdout.write("Answer: ");
    const line = await reader.next();
    if (line === null) return undefined;
    const trimmed = line.trim();
    let text = trimmed;
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed) - 1;
      if (index >= 0 && index < words.length) text = words[index][0];
    }
    try {
      driver.answer({ [question.id]: text });
      return text;
    } catch (error) {
      if (error instanceof PartsError && ["answer", "no_question", "answered"].includes(error.code)) {
        writeLine(ctx.stdout, error.message);
        continue;
      }
      throw error;
    }
  }
}

/** `action(driver)` with the run `id`, as the agent that started it. Nothing of the run goes on afterwards. */
async function withDriver(id, ctx, action) {
  const runDir = findRunDir(ctx.root ?? partsRoot(), id);
  const { stored, caller } = callerOfRun(runDir);
  return withCaller(caller, async () => {
    const driver = await RunDriver.open(runDir, servicesFor(ctx, caller), { source: "terminal" });
    try {
      if (!stored) await rememberCaller({ runDir }, caller);
      return await action(driver);
    } finally {
      await driver.pause().catch(() => { /* it may already be stopped or closed */ });
      driver.close();
    }
  });
}

async function cmdRun(args, ctx) {
  const { id, json } = parseOneId(args, "--json", USAGE_RUN);
  return withDriver(id, ctx, async (driver) => {
    const reader = ctx.isInteractive && !json ? createLineReader(ctx.stdin, ctx.signal) : undefined;
    try {
      driver.go();
      let lastKey = "";
      const show = async (force = false) => {
        const state = await describeRun(driver.runDir);
        const key = stateKey(state);
        if (force || key !== lastKey) {
          lastKey = key;
          writeLine(json ? ctx.stderr : ctx.stdout, stateLine(state));
        }
        return state;
      };
      let state = await show(true);
      for (;;) {
        if (ctx.signal?.aborted) return 130;
        const open = openQuestions(driver.chain);
        const isAlone = json || !ctx.isInteractive;
        // Without anybody to ask, the other parts go on as far as they can.
        if (open.length && state.questions?.length && !(isAlone && stateOf(driver.chain) === "working")) {
          if (isAlone) {
            if (json) ctx.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
            else printQuestionLines(state, ctx);
            return 3;
          }
          for (const question of open) {
            const answered = await askQuestion(driver, question, state, ctx, reader);
            if (answered === undefined) return ctx.signal?.aborted ? 130 : 3;
            driver.go();
          }
          state = await show();
          continue;
        }
        if (["ready", "landed", "empty"].includes(state.state)) {
          if (json) ctx.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
          else writeLine(ctx.stdout, state.next);
          return 0;
        }
        const news = await waitForNext(driver, ctx, () => show());
        if (news.aborted) return 130;
        state = await show();
      }
    } catch (error) {
      if (ctx.signal?.aborted && error instanceof PartsError && error.code === "paused") return 130;
      throw error;
    } finally {
      reader?.close();
    }
  });
}

function printLanding(result, driver, ctx) {
  const run = readRun(driver.runDir);
  const { outcome, files = [], stopped, conflicts = [], isReviewed, notReviewed = [] } = result;
  if (outcome === "merge") {
    writeLine(ctx.stdout, "Files in the project changed since the run started. They were merged on top and have to be tested first.");
    if (conflicts.length) writeLine(ctx.stdout, `Conflicts: ${conflicts.join(", ")}.`);
    writeLine(ctx.stdout, `Run: agent-hub parts run ${run.id}`);
    return 0;
  }
  if (outcome === "stopped") {
    writeLine(ctx.stderr, `Nothing was landed at ${stopped?.path ?? "a file"}: ${stopped?.reason ?? "it is in the way"}.`);
    return 1;
  }
  writeLine(ctx.stdout, `Landed ${files.length} file${files.length === 1 ? "" : "s"} into ${run.project}.`);
  for (const file of files) {
    const path = typeof file === "string" ? file : file.path;
    writeLine(ctx.stdout, `  ${path}${file.hash ? "" : " (deleted)"}`);
  }
  if (isReviewed === false) writeLine(ctx.stdout, "The change was not fully reviewed.");
  else if (isReviewed) writeLine(ctx.stdout, "Audited and debloated by the run.");
  if (notReviewed.length) writeLine(ctx.stdout, `Other changes in: ${notReviewed.join(", ")}.`);
  return 0;
}

async function cmdLand(args, ctx) {
  const { id, yes } = parseOneId(args, "--yes", USAGE_LAND);
  return withDriver(id, ctx, async (driver) => {
    const state = stateOf(driver.chain);
    if (!["ready", "landed"].includes(state)) throw new PartsError("not_ready", `The run is not ready to land: ${state}.`);
    if (state === "ready" && !yes) {
      const files = await changedFiles(driver.runDir);
      const run = readRun(driver.runDir);
      const question = `Land ${files.length} file${files.length === 1 ? "" : "s"} into ${run.project}? [y/N] `;
      let confirmed;
      if (typeof ctx.askYesNo === "function") {
        confirmed = Boolean(await ctx.askYesNo(question));
      } else if (ctx.isInteractive) {
        ctx.stdout.write(question);
        const reader = createLineReader(ctx.stdin, ctx.signal);
        try {
          const line = await reader.next();
          confirmed = line !== null && /^y(?:es)?$/i.test(line.trim());
        } finally {
          reader.close();
        }
      } else {
        throw new Error("Landing asks before it writes. Run it in a terminal, or pass --yes.");
      }
      if (!confirmed) {
        if (ctx.signal?.aborted) return 130;
        writeLine(ctx.stdout, "Cancelled.");
        return 0;
      }
    }
    return printLanding(await driver.land(), driver, ctx);
  });
}

async function cmdEnd(args, ctx) {
  const { id, discard } = parseOneId(args, "--discard", USAGE_END);
  return withDriver(id, ctx, async (driver) => {
    const { kept } = await driver.end({ discard });
    writeLine(ctx.stdout, `Ended run ${id}.`);
    if (kept.length) writeLine(ctx.stdout, `You changed these files after the landing began, so they stay as they are: ${someOf(kept)}.`);
    return 0;
  });
}

/** The `parts` command. `args` are the words after it. */
export async function partsCommand(args, {
  config, stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT,
  stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, signal,
  isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask, runCommand, root, askYesNo, cwd = process.cwd(),
} = {}) {
  try {
    const cfg = config ?? loadConfig();
    const context = { config: cfg, stateDir, stdout, stderr, stdin, signal, isInteractive, ask, runCommand, root, askYesNo, cwd };
    const [first, ...rest] = Array.isArray(args) ? args : [];
    if (first === "run") return await cmdRun(rest, context);
    if (first === "land") return await cmdLand(rest, context);
    if (first === "end") return await cmdEnd(rest, context);
    if (first === "list") return await cmdList(rest, context);
    if (first === undefined || first.startsWith("-")) return await cmdList(args, context);
    throw new UsageError(USAGE);
  } catch (error) {
    if (error instanceof UsageError) {
      writeLine(stderr, error.message);
      return 2;
    }
    writeLine(stderr, error?.message ?? String(error));
    return 1;
  }
}
