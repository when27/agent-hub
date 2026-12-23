// Work queue store: one JSON file per job under <stateDir>/local/work, shared safely by several processes.
// Every change is read-check-write under the hub mutex; reads skip damaged or foreign files and never delete them.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delayPromise } from "node:timers/promises";
import { ROLES, isPlainObject, retryWhileBusy, writeJsonFile } from "../harness-hub/protocol.js";
import { LOCK_MAX_AGE_MS, isAlive, withMutex } from "../locks.js";

export const WORK_STATES = Object.freeze(["open", "taken", "queued", "running", "done", "failed", "cancelled"]);
export const FINISHED_STATES = Object.freeze(["done", "failed", "cancelled"]);
export const WORK_ID_PATTERN = /^work_[0-9a-f]{16}$/;
export const MAX_TASK_CHARS = 100000;
export const MAX_TITLE_CHARS = 200;
export const MAX_SOURCE_CHARS = 100;
export const MAX_ANSWER_CHARS = 200000;
export const MAX_ERROR_CHARS = 500;
export const MAX_TIMEOUT_SEC = 5400;

const FINISHED = new Set(FINISHED_STATES);
const MAX_JOB_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BY_CHARS = 200;
const MAX_AGENT_CHARS = 100;
const MAX_MODEL_CHARS = 200;
const MAX_EFFORT_CHARS = 40;
const ANSWER_CUT_NOTE = `\n\n[agent-hub: answer cut at ${MAX_ANSWER_CHARS} characters]`;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const RESERVED_AGENT_NAMES = new Set(["__proto__", "prototype", "constructor"]);

const THIS_PROCESS = randomUUID();

const DEFAULT_LIMITS = Object.freeze({
  maxWaiting: 200,
  maxFinished: 500,
  pruneAgeMs: 7 * 24 * 60 * 60 * 1000,
  listLimit: 50,
  maxListLimit: 500,
  pollMs: 250,
});

const SUBMIT_FIELDS = new Set(["task", "title", "source", "agent", "model", "effort", "role", "alibaba", "timeoutSec"]);
const TAKE_FIELDS = new Set(["id", "by"]);
const FINISH_FIELDS = new Set(["by", "answer", "error"]);
const RELEASE_FIELDS = new Set(["by"]);
const COMPLETE_FIELDS = new Set(["answer", "error"]);
const LIST_FIELDS = new Set(["state", "limit"]);
const WAIT_FIELDS = new Set(["timeoutMs", "signal"]);

export class WorkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WorkError";
    this.code = code;
  }
}

export function isWorkId(value) {
  return typeof value === "string" && WORK_ID_PATTERN.test(value);
}

function printable(value, max = 60) {
  return String(value ?? "").replace(CONTROL_CHARS, " ").slice(0, max);
}

function checkId(id) {
  if (!isWorkId(id)) {
    throw new WorkError("invalid", "A work id looks like work_ followed by 16 lowercase hex characters.");
  }
}

function checkObject(value, label) {
  if (!isPlainObject(value)) throw new WorkError("invalid", `${label} must be a JSON object.`);
}

function checkKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new WorkError("invalid", `Unsupported field "${printable(key)}" in ${label}.`);
  }
}

function singleLine(value, field, max) {
  if (typeof value !== "string") throw new WorkError("invalid", `"${field}" must be a string.`);
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw new WorkError("invalid", `"${field}" must be a single line without control characters.`);
  }
  const text = value.trim();
  if (!text) throw new WorkError("invalid", `"${field}" must not be empty.`);
  if (text.length > max) throw new WorkError("invalid", `"${field}" must be at most ${max} characters.`);
  return text;
}

function agentName(value) {
  const name = singleLine(value, "agent", MAX_AGENT_CHARS);
  if (!AGENT_NAME_PATTERN.test(name) || RESERVED_AGENT_NAMES.has(name)) {
    throw new WorkError("invalid", '"agent" is not a valid agent name.');
  }
  return name;
}

function deriveTitle(task) {
  for (const raw of task.split(/\r\n|\r|\n/)) {
    const line = raw.replace(CONTROL_CHARS, "").trim();
    if (line) return line.slice(0, MAX_TITLE_CHARS);
  }
  return "Work";
}

export function truncateAnswer(text) {
  return text.length > MAX_ANSWER_CHARS ? text.slice(0, MAX_ANSWER_CHARS) + ANSWER_CUT_NOTE : text;
}

/** Error text for jobs: one line, no stack frames, at most 500 characters. */
export function sanitizeErrorText(value, fallback = "The job failed.") {
  const text = typeof value === "string" ? value : String(value ?? "");
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
    if (!line) continue;
    if (/^at\s/.test(line)) continue;
    if (/^(?:file|node|internal):/.test(line)) continue;
    if (/^Node\.js v\d+/i.test(line)) continue;
    lines.push(line);
  }
  const oneLine = lines.join(" ").replace(/\s+/g, " ").trim();
  if (!oneLine) return fallback;
  return oneLine.slice(0, MAX_ERROR_CHARS);
}

function normalizeError(raw) {
  if (!isPlainObject(raw)) throw new WorkError("invalid", '"error" must be an object with a message.');
  checkKeys(raw, new Set(["code", "message"]), '"error"');
  if (typeof raw.message !== "string") throw new WorkError("invalid", '"error.message" must be a string.');
  let code = "failed";
  if (raw.code !== undefined) {
    if (typeof raw.code !== "string") throw new WorkError("invalid", '"error.code" must be a string.');
    const cleaned = raw.code.replace(CONTROL_CHARS, " ").trim();
    if (cleaned) code = cleaned.slice(0, 40);
  }
  return { code, message: sanitizeErrorText(raw.message) };
}

function outcomeFrom(options) {
  const hasAnswer = options.answer !== undefined;
  const hasError = options.error !== undefined;
  if (hasAnswer === hasError) throw new WorkError("invalid", 'Pass exactly one of "answer" or "error".');
  if (hasAnswer) {
    if (typeof options.answer !== "string") throw new WorkError("invalid", '"answer" must be a string.');
    return { answer: truncateAnswer(options.answer) };
  }
  return { error: normalizeError(options.error) };
}

function parseJobText(raw, id) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  if (value.v !== 1 || value.id !== id) return undefined;
  if (typeof value.state !== "string" || !WORK_STATES.includes(value.state)) return undefined;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return undefined;
  if (typeof value.title !== "string" || typeof value.task !== "string" || typeof value.source !== "string") return undefined;
  return value;
}

function compareOldest(a, b) {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareNewest(a, b) {
  return -compareOldest(a, b);
}

function summarize(job) {
  const { task, answer, owner, ...rest } = job;
  return {
    ...rest,
    taskChars: typeof task === "string" ? task.length : 0,
    answerChars: typeof answer === "string" ? answer.length : 0,
  };
}

/**
 * Create a work queue over one state folder. `limits` may change maxWaiting, maxFinished, pruneAgeMs,
 * listLimit, maxListLimit, pollMs and delay (a test hook with the timers/promises timeout signature).
 */
export function createWorkQueue({ stateDir, now = Date.now, limits: limitOverrides } = {}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) throw new TypeError("stateDir must be a folder path.");
  if (typeof now !== "function") throw new TypeError("now must be a function.");
  const limits = { ...DEFAULT_LIMITS, ...(limitOverrides ?? {}) };
  for (const name of ["maxWaiting", "maxFinished", "listLimit", "maxListLimit"]) {
    if (!Number.isInteger(limits[name]) || limits[name] < 1) throw new TypeError(`${name} must be a positive whole number.`);
  }
  if (!Number.isInteger(limits.pollMs) || limits.pollMs < 0) throw new TypeError("pollMs must be a whole number.");
  if (!Number.isFinite(limits.pruneAgeMs) || limits.pruneAgeMs < 0) throw new TypeError("pruneAgeMs must be a number.");
  if (limits.delay !== undefined && typeof limits.delay !== "function") throw new TypeError("delay must be a function.");

  const workDir = join(stateDir, "local", "work");
  const lockDir = join(stateDir, "locks");
  const wait = typeof limits.delay === "function"
    ? limits.delay
    : (ms, signal) => delayPromise(ms, undefined, signal ? { signal } : undefined);

  function jobPath(id) {
    return join(workDir, `${id}.json`);
  }

  function readJobFile(file, id) {
    let raw;
    try {
      const stats = statSync(file);
      if (!stats.isFile() || stats.size > MAX_JOB_FILE_BYTES) return undefined;
      // Windows refuses this for a moment while the file is replaced. The runner would take the job for removed.
      raw = retryWhileBusy(() => readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    return parseJobText(raw, id);
  }

  function readJob(id) {
    return readJobFile(jobPath(id), id);
  }

  function listJobIds() {
    let entries;
    try {
      entries = readdirSync(workDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const ids = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (isWorkId(id)) ids.push(id);
    }
    return ids;
  }

  // The runner looks every second, and finished jobs can hold long answers: a file is read again only when it changed.
  let known = new Map();

  /** Every readable job without its task and answer. */
  function listAll() {
    const current = new Map();
    for (const id of listJobIds()) {
      let stats;
      try {
        stats = statSync(jobPath(id));
      } catch {
        continue; // removed since the listing
      }
      const version = `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
      const before = known.get(id);
      if (before?.version === version) {
        current.set(id, before);
        continue;
      }
      const job = readJob(id);
      if (job) current.set(id, { version, summary: Object.freeze(summarize(job)) });
    }
    known = current;
    return [...current.values()].map(({ summary }) => summary);
  }

  /** The oldest job in this state, read in full. */
  function oldest(state) {
    const found = listAll().filter((job) => job.state === state).sort(compareOldest)[0];
    return found && readJob(found.id);
  }

  function writeJob(job) {
    writeJsonFile(jobPath(job.id), job);
  }

  function mutate(fn) {
    return withMutex(lockDir, fn);
  }

  async function submit(request) {
    checkObject(request, "The work request");
    checkKeys(request, SUBMIT_FIELDS, "the work request");
    const task = request.task;
    if (typeof task !== "string" || task.length < 1 || task.length > MAX_TASK_CHARS) {
      throw new WorkError("invalid", `"task" must be a string of 1 to ${MAX_TASK_CHARS} characters.`);
    }
    if (!task.trim()) throw new WorkError("invalid", '"task" must not be blank.');
    const title = request.title === undefined ? deriveTitle(task) : singleLine(request.title, "title", MAX_TITLE_CHARS);
    const source = request.source === undefined ? "unknown" : singleLine(request.source, "source", MAX_SOURCE_CHARS);
    const agent = request.agent === undefined ? undefined : agentName(request.agent);
    let model;
    if (request.model !== undefined) model = singleLine(request.model, "model", MAX_MODEL_CHARS);
    let effort;
    if (request.effort !== undefined) effort = singleLine(request.effort, "effort", MAX_EFFORT_CHARS);
    let role;
    if (request.role !== undefined) {
      if (typeof request.role !== "string" || !ROLES.includes(request.role)) {
        throw new WorkError("invalid", `"role" must be one of: ${ROLES.join(", ")}.`);
      }
      role = request.role;
    }
    let alibaba;
    if (request.alibaba !== undefined) {
      if (typeof request.alibaba !== "boolean") throw new WorkError("invalid", '"alibaba" must be true or false.');
      alibaba = request.alibaba;
    }
    let timeoutSec;
    if (request.timeoutSec !== undefined) {
      if (!Number.isInteger(request.timeoutSec) || request.timeoutSec < 1 || request.timeoutSec > MAX_TIMEOUT_SEC) {
        throw new WorkError("invalid", `"timeoutSec" must be a whole number from 1 to ${MAX_TIMEOUT_SEC}.`);
      }
      timeoutSec = request.timeoutSec;
    }
    if (agent === undefined && (model !== undefined || effort !== undefined || alibaba !== undefined)) {
      throw new WorkError("invalid", '"model", "effort" and "alibaba" need an "agent".');
    }

    return mutate(() => {
      const jobs = listAll();
      const unfinished = jobs.filter((job) => !FINISHED.has(job.state)).length;
      if (unfinished >= limits.maxWaiting) {
        throw new WorkError("full", `The work queue is full: at most ${limits.maxWaiting} unfinished jobs are allowed.`);
      }
      let id;
      do {
        id = `work_${randomBytes(8).toString("hex")}`;
      } while (existsSync(jobPath(id)) || jobs.some((job) => job.id === id));
      const job = {
        v: 1,
        id,
        state: agent === undefined ? "open" : "queued",
        title,
        task,
        source,
        createdAt: now(),
      };
      if (agent !== undefined) job.agent = agent;
      if (model !== undefined) job.model = model;
      if (effort !== undefined) job.effort = effort;
      if (role !== undefined) job.role = role;
      if (alibaba !== undefined) job.alibaba = alibaba;
      if (timeoutSec !== undefined) job.timeoutSec = timeoutSec;
      writeJob(job);
      return job;
    });
  }

  function get(id) {
    checkId(id);
    return readJob(id);
  }

  function list(options = {}) {
    checkObject(options, "list options");
    checkKeys(options, LIST_FIELDS, "list options");
    const state = options.state;
    if (state !== undefined && (typeof state !== "string" || !WORK_STATES.includes(state))) {
      throw new WorkError("invalid", `"state" must be one of: ${WORK_STATES.join(", ")}.`);
    }
    const limit = options.limit === undefined ? limits.listLimit : options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.maxListLimit) {
      throw new WorkError("invalid", `"limit" must be a whole number from 1 to ${limits.maxListLimit}.`);
    }
    return listAll()
      .filter((job) => state === undefined || job.state === state)
      .sort(compareNewest)
      .slice(0, limit)
      .map((job) => ({ ...job }));
  }

  async function take(options = {}) {
    checkObject(options, "take options");
    checkKeys(options, TAKE_FIELDS, "take options");
    const by = singleLine(options.by, "by", MAX_BY_CHARS);
    const id = options.id;
    if (id !== undefined) checkId(id);
    return mutate(() => {
      let job;
      if (id !== undefined) {
        job = readJob(id);
        if (!job) throw new WorkError("not_found", `Work job ${id} was not found.`);
        if (job.state !== "open") throw new WorkError("conflict", `Work job ${id} is ${job.state}, not open.`);
      } else {
        job = oldest("open");
        if (!job) return undefined;
      }
      job.state = "taken";
      job.takenBy = by;
      job.startedAt = now();
      delete job.owner;
      delete job.finishedAt;
      writeJob(job);
      return job;
    });
  }

  function existingJob(id) {
    const job = readJob(id);
    if (!job) throw new WorkError("not_found", `Work job ${id} was not found.`);
    return job;
  }

  function saveOutcome(job, { answer, error }) {
    job.finishedAt = now();
    delete job.owner;
    delete job.answer;
    delete job.error;
    if (answer !== undefined) Object.assign(job, { state: "done", answer });
    else Object.assign(job, { state: "failed", error });
    writeJob(job);
    return job;
  }

  async function finish(id, options) {
    checkId(id);
    checkObject(options, "finish options");
    checkKeys(options, FINISH_FIELDS, "finish options");
    const by = singleLine(options.by, "by", MAX_BY_CHARS);
    const outcome = outcomeFrom(options);
    return mutate(() => {
      const job = existingJob(id);
      if (job.state !== "taken") throw new WorkError("conflict", `Work job ${id} is ${job.state}, not taken.`);
      if (job.takenBy !== by) throw new WorkError("conflict", `Work job ${id} was taken by someone else.`);
      return saveOutcome(job, outcome);
    });
  }

  async function release(id, options) {
    checkId(id);
    checkObject(options, "release options");
    checkKeys(options, RELEASE_FIELDS, "release options");
    const by = singleLine(options.by, "by", MAX_BY_CHARS);
    return mutate(() => {
      const job = existingJob(id);
      if (job.state !== "taken") throw new WorkError("conflict", `Work job ${id} is ${job.state}, not taken.`);
      if (job.takenBy !== by) throw new WorkError("conflict", `Work job ${id} was taken by someone else.`);
      job.state = "open";
      delete job.takenBy;
      delete job.startedAt;
      delete job.owner;
      delete job.finishedAt;
      writeJob(job);
      return job;
    });
  }

  async function cancel(id) {
    checkId(id);
    return mutate(() => {
      const job = existingJob(id);
      if (FINISHED.has(job.state)) throw new WorkError("conflict", `Work job ${id} is already ${job.state}.`);
      job.state = "cancelled";
      job.finishedAt = now();
      delete job.takenBy;
      delete job.owner;
      delete job.answer;
      delete job.error;
      writeJob(job);
      return job;
    });
  }

  async function remove(id) {
    checkId(id);
    return mutate(() => {
      const job = existingJob(id);
      if (!FINISHED.has(job.state)) throw new WorkError("conflict", `Work job ${id} is ${job.state}; only finished jobs can be removed.`);
      rmSync(jobPath(id), { force: true });
      return job;
    });
  }

  async function claimQueued() {
    // Almost every look finds nothing, and then nobody has to wait for the lock.
    if (!listAll().some((job) => job.state === "queued")) return undefined;
    return mutate(() => {
      const job = oldest("queued");
      if (!job) return undefined;
      job.state = "running";
      job.owner = { pid: process.pid, process: THIS_PROCESS };
      job.startedAt = now();
      writeJob(job);
      return job;
    });
  }

  // Runner-only: put a job the agent refused as busy back in the queue. A job cancelled meanwhile stays cancelled.
  async function requeue(id) {
    checkId(id);
    return mutate(() => {
      const job = existingJob(id);
      if (job.state !== "running") return job;
      job.state = "queued";
      delete job.owner;
      delete job.startedAt;
      writeJob(job);
      return job;
    });
  }

  async function complete(id, options) {
    checkId(id);
    checkObject(options, "complete options");
    checkKeys(options, COMPLETE_FIELDS, "complete options");
    const outcome = outcomeFrom(options);
    return mutate(() => {
      const job = existingJob(id);
      if (job.state === "cancelled") return job;
      if (job.state !== "running") throw new WorkError("conflict", `Work job ${id} is ${job.state}, not running.`);
      return saveOutcome(job, outcome);
    });
  }

  /** Process numbers are used again, in a container even by the next start, so the number alone proves nothing. */
  function isRunning({ owner, startedAt }) {
    if (owner?.pid === process.pid) return owner.process === THIS_PROCESS;
    return isAlive(owner?.pid) && now() - startedAt < LOCK_MAX_AGE_MS;
  }

  async function recover() {
    return mutate(() => {
      const recovered = [];
      for (const { id, state } of listAll()) {
        const job = state === "running" ? readJob(id) : undefined;
        if (!job || isRunning(job)) continue;
        job.state = "failed";
        job.error = {
          code: "interrupted",
          message: "The process that was running this job stopped before it finished.",
        };
        job.finishedAt = now();
        delete job.owner;
        writeJob(job);
        recovered.push(job);
      }
      return recovered;
    });
  }

  async function prune() {
    return mutate(() => {
      const nowMs = now();
      const jobs = listAll();
      const finished = jobs.filter((job) => FINISHED.has(job.state)).sort((a, b) => {
        const at = Number.isFinite(a.finishedAt) ? a.finishedAt : a.createdAt;
        const bt = Number.isFinite(b.finishedAt) ? b.finishedAt : b.createdAt;
        if (at !== bt) return bt - at;
        return compareNewest(a, b);
      });
      let removed = 0;
      let kept = 0;
      for (const job of finished) {
        const at = Number.isFinite(job.finishedAt) ? job.finishedAt : job.createdAt;
        const tooOld = nowMs - at > limits.pruneAgeMs;
        if (!tooOld && kept < limits.maxFinished) {
          kept += 1;
          continue;
        }
        rmSync(jobPath(job.id), { force: true });
        removed += 1;
      }
      return removed;
    });
  }

  async function waitFor(id, options = {}) {
    checkId(id);
    checkObject(options, "waitFor options");
    checkKeys(options, WAIT_FIELDS, "waitFor options");
    const timeoutMs = options.timeoutMs === undefined ? 0 : options.timeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new WorkError("invalid", '"timeoutMs" must be a number from 0 upward.');
    }
    const signal = options.signal;
    if (signal !== undefined && (typeof signal !== "object" || signal === null || typeof signal.aborted !== "boolean")) {
      throw new WorkError("invalid", '"signal" must be an AbortSignal.');
    }
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const job = readJob(id);
      if (!job || FINISHED.has(job.state)) return job;
      const remaining = deadline - performance.now();
      if (remaining <= 0 || signal?.aborted) return job;
      await waitStep(Math.min(limits.pollMs, remaining), signal);
      if (signal?.aborted) return readJob(id);
    }
  }

  async function waitStep(ms, signal) {
    if (!signal) {
      await wait(ms);
      return;
    }
    if (signal.aborted) return;
    let onAbort;
    const aborted = new Promise((resolvePromise) => {
      onAbort = () => resolvePromise();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const waited = Promise.resolve()
      .then(() => wait(ms, signal))
      .catch((err) => {
        if (err?.name === "AbortError" || signal.aborted) return;
        throw err;
      });
    try {
      await Promise.race([waited, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    submit,
    get,
    list,
    take,
    finish,
    release,
    cancel,
    remove,
    claimQueued,
    requeue,
    complete,
    recover,
    prune,
    waitFor,
  };
}
