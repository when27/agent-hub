// The `work` CLI command: list, show, add, take, finish, release, cancel and clear on the shared
// work queue. Returns the exit code (0 ok, 1 failed, 2 wrong usage) and never calls process.exit.
import { readStdinText } from "../stdin-text.js";
import { FINISHED_STATES, WORK_STATES, WorkError, createWorkQueue } from "./store.js";
import { announcedQueue } from "./announce.js";
import { formatJob, formatJobs, stripControls, workPrompt } from "./present.js";

const USAGE = Object.freeze({
  root: "Usage: agent-hub work <command> [options]",
  list: "Usage: agent-hub work list [--state S] [--json]",
  show: "Usage: agent-hub work show ID [--json]",
  add: 'Usage: agent-hub work add "<task>" [--agent A] [--model M] [--effort E] [--title T] [--source S]',
  take: "Usage: agent-hub work take [ID] [--by NAME]",
  finish: "Usage: agent-hub work finish ID [--by NAME] --answer TEXT|-",
  release: "Usage: agent-hub work release ID [--by NAME]",
  cancel: "Usage: agent-hub work cancel ID",
  clear: "Usage: agent-hub work clear",
});


class UsageError extends Error {
  constructor(detail, usage) {
    super(detail ? `${stripControls(detail)}\n${usage}` : usage);
    this.name = "UsageError";
  }
}

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function splitOptions(tokens, { valueFlags = [], booleanFlags = [] } = {}, usage) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--") {
      positionals.push(...tokens.slice(index + 1));
      break;
    }
    if (typeof token === "string" && token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      if (booleanFlags.includes(name)) {
        if (eq !== -1) throw new UsageError(`--${name} does not take a value.`, usage);
        options[name] = true;
      } else if (valueFlags.includes(name)) {
        let value;
        if (eq !== -1) {
          value = token.slice(eq + 1);
        } else {
          index += 1;
          if (index >= tokens.length) throw new UsageError(`--${name} needs a value.`, usage);
          value = tokens[index];
        }
        options[name] = value;
      } else {
        throw new UsageError(`Unknown option --${name}.`, usage);
      }
    } else {
      positionals.push(token);
    }
  }
  return { options, positionals };
}

function withoutOwner(job) {
  const { owner, ...rest } = job;
  return rest;
}

async function runList(queue, tokens, { stdout }) {
  const usage = USAGE.list;
  const { options, positionals } = splitOptions(tokens, { valueFlags: ["state"], booleanFlags: ["json"] }, usage);
  if (positionals.length) throw new UsageError(`Unexpected argument ${JSON.stringify(stripControls(positionals[0]))}.`, usage);
  const state = options.state;
  if (state !== undefined && !WORK_STATES.includes(state)) {
    throw new UsageError(`Unknown state ${JSON.stringify(stripControls(state))}.`, usage);
  }
  const jobs = queue.list({ state, limit: 500 });
  if (options.json) stdout.write(`${JSON.stringify(jobs, null, 2)}\n`);
  else writeLine(stdout, formatJobs(jobs));
  return 0;
}

async function runShow(queue, tokens, { stdout, stderr }) {
  const usage = USAGE.show;
  const { options, positionals } = splitOptions(tokens, { booleanFlags: ["json"] }, usage);
  if (positionals.length !== 1) throw new UsageError("show needs one work id.", usage);
  const id = positionals[0];
  const job = queue.get(id);
  if (!job) {
    writeLine(stderr, `Work job ${stripControls(id)} was not found.`);
    return 1;
  }
  if (options.json) stdout.write(`${JSON.stringify(withoutOwner(job), null, 2)}\n`);
  else writeLine(stdout, formatJob(job));
  return 0;
}

async function runAdd(queue, tokens, { stdout, stdin }) {
  const usage = USAGE.add;
  const { options, positionals } = splitOptions(
    tokens,
    { valueFlags: ["agent", "model", "effort", "title", "source"] },
    usage,
  );
  if (positionals.length !== 1) throw new UsageError("add needs one task argument.", usage);
  let task = positionals[0];
  if (task === "-") task = await readStdinText(stdin);
  const request = { task };
  for (const key of ["agent", "model", "effort", "title", "source"]) {
    if (options[key] !== undefined) request[key] = options[key];
  }
  const job = await queue.submit(request);
  writeLine(stdout, `Added ${job.id} (${job.state}): ${stripControls(job.title)}`);
  if (job.state === "queued") writeLine(stdout, "This job starts when `agent-hub serve` runs.");
  return 0;
}

async function runTake(queue, tokens, { stdout, stderr }) {
  const usage = USAGE.take;
  const { options, positionals } = splitOptions(tokens, { valueFlags: ["by"] }, usage);
  if (positionals.length > 1) throw new UsageError("take accepts at most one work id.", usage);
  const by = options.by ?? "terminal";
  const request = positionals.length === 1 ? { id: positionals[0], by } : { by };
  const job = await queue.take(request);
  if (!job) {
    writeLine(stderr, "No open work jobs.");
    return 1;
  }
  writeLine(stdout, workPrompt(job));
  return 0;
}

async function runFinish(queue, tokens, { stdout, stdin }) {
  const usage = USAGE.finish;
  const { options, positionals } = splitOptions(tokens, { valueFlags: ["by", "answer"] }, usage);
  if (positionals.length !== 1) throw new UsageError("finish needs one work id.", usage);
  if (options.answer === undefined) throw new UsageError("finish needs --answer TEXT or --answer -.", usage);
  const by = options.by ?? "terminal";
  let answer = options.answer;
  if (answer === "-") answer = await readStdinText(stdin);
  const job = await queue.finish(positionals[0], { by, answer });
  writeLine(stdout, `Finished ${job.id} (${job.state}).`);
  return 0;
}

async function runRelease(queue, tokens, { stdout }) {
  const usage = USAGE.release;
  const { options, positionals } = splitOptions(tokens, { valueFlags: ["by"] }, usage);
  if (positionals.length !== 1) throw new UsageError("release needs one work id.", usage);
  const by = options.by ?? "terminal";
  const job = await queue.release(positionals[0], { by });
  writeLine(stdout, `Released ${job.id} (${job.state}).`);
  return 0;
}

async function runCancel(queue, tokens, { stdout }) {
  const usage = USAGE.cancel;
  const { positionals } = splitOptions(tokens, {}, usage);
  if (positionals.length !== 1) throw new UsageError("cancel needs one work id.", usage);
  const job = await queue.cancel(positionals[0]);
  writeLine(stdout, `Cancelled ${job.id} (${job.state}).`);
  return 0;
}

async function runClear(queue, tokens, { stdout }) {
  const usage = USAGE.clear;
  const { positionals } = splitOptions(tokens, {}, usage);
  if (positionals.length) throw new UsageError("clear takes no arguments.", usage);
  let removed = 0;
  for (const state of FINISHED_STATES) {
    for (;;) {
      const jobs = queue.list({ state, limit: 500 });
      if (!jobs.length) break;
      for (const job of jobs) {
        try {
          await queue.remove(job.id);
          removed += 1;
        } catch (err) {
          if (err instanceof WorkError && err.code === "not_found") continue;
          throw err;
        }
      }
      if (jobs.length < 500) break;
    }
  }
  writeLine(stdout, `Cleared ${removed} finished job${removed === 1 ? "" : "s"}.`);
  return 0;
}

/** Run the `work` command. `args` are the words after it; resolves to the exit code. */
export async function workCommand(args, {
  stateDir, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, now = Date.now, notifier,
} = {}) {
  const tokens = Array.isArray(args) ? args : [];
  const [command, ...rest] = tokens;
  let queue;
  try {
    queue = createWorkQueue({ stateDir, now });
    if (notifier) queue = announcedQueue(queue, notifier);
  } catch (err) {
    writeLine(stderr, stripControls(err?.message ?? String(err)));
    return 1;
  }
  try {
    switch (command) {
      case "list":
        return await runList(queue, rest, { stdout, stderr });
      case "show":
        return await runShow(queue, rest, { stdout, stderr });
      case "add":
        return await runAdd(queue, rest, { stdout, stdin });
      case "take":
        return await runTake(queue, rest, { stdout, stderr });
      case "finish":
        return await runFinish(queue, rest, { stdout, stdin });
      case "release":
        return await runRelease(queue, rest, { stdout });
      case "cancel":
        return await runCancel(queue, rest, { stdout });
      case "clear":
        return await runClear(queue, rest, { stdout });
      case undefined:
      case "help":
      case "--help":
      case "-h":
        for (const line of Object.values(USAGE)) writeLine(stderr, line);
        return 2;
      default:
        writeLine(stderr, `Unknown command ${JSON.stringify(stripControls(command))}.`);
        writeLine(stderr, USAGE.root);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      writeLine(stderr, err.message);
      return 2;
    }
    if (err instanceof WorkError) {
      writeLine(stderr, stripControls(err.message));
      return err.code === "invalid" ? 2 : 1;
    }
    writeLine(stderr, stripControls(err?.message ?? String(err)));
    return 1;
  }
}