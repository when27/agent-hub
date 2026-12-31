// What hubs, hooks and the Harness Hub window agree on: names, limits, the state file that says
// where the window listens, and the report a harness sends about one of its chats.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const WINDOW_VERSION = 2;
export const CLOSED_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** How often and how long hubs look for the window, and how long a starting or unusable window is believed. */
export const WINDOW_TIMING = Object.freeze({
  pollMs: 100,
  waitMs: 15000,
  startingStaleMs: 20000,
  noneCooldownMs: 10 * 60 * 1000,
});

/** The harnesses the window recognises, by AGENT_HUB_CALLER name. */
export const HARNESSES = Object.freeze({
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  deepseek: "DeepSeek Harness",
});

/** What a helper does for the main agent. The main agent itself is always the architect. */
export const ROLES = Object.freeze(["reader", "planner", "implementor", "auditor", "test-writer", "merger", "debloater"]);

export const SESSION_EVENTS = Object.freeze(["prompt", "active", "stop"]);

/** What a chat reports about the audit and debloat steps of its code changes. */
export const REVIEW_STATES = Object.freeze(["done", "missing", "skipped"]);

export const LIMITS = Object.freeze({ id: 128, folder: 120, model: 120, effort: 40, prompt: 20000, path: 4096 });
export const HARNESS_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
export const ITEM_STATES = new Set(["running", "done", "failed"]);

// Elsewhere these codes mean a real problem that waiting does not solve.
const BUSY_CODES = new Set(process.platform === "win32" ? ["EPERM", "EACCES", "EBUSY"] : []);
const BUSY_LIMIT_MS = 250; // this blocks the thread, also in hooks and in the hub
const BUSY_BURST_MS = 5;
const REPLACING_MAX_AGE_MS = 2000; // an older moved-aside record was left by a writer that was killed

/** An object as JSON or a literal gives it: no array and no class instance. */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function text(value, max) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function processId(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The last two parts of a folder path: enough to recognise it without showing the whole path. */
export function folderLabel(folder) {
  if (typeof folder !== "string") return "";
  const label = folder.split(/[\\/]+/).filter(Boolean).slice(-2).join("/");
  return label.length > LIMITS.folder ? label.slice(0, LIMITS.folder - 1) + "…" : label;
}

/** Which chat a call or report comes from. Any part may be missing, but not the harness. */
export function normalizeOrigin(raw) {
  if (!isPlainObject(raw)) return undefined;
  const harness = typeof raw.harness === "string" ? raw.harness.toLowerCase() : "";
  if (!HARNESS_PATTERN.test(harness)) return undefined;
  const out = { harness };
  // An id is compared, so a shortened one would be wrong rather than incomplete.
  if (typeof raw.id === "string" && raw.id && raw.id.length <= LIMITS.id) out.id = raw.id;
  const pid = processId(raw.pid);
  if (pid) out.pid = pid;
  return out;
}

/** The known keys and values of a review report, or undefined when nothing valid is left. */
export function normalizeReview(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  for (const key of ["audit", "debloat"]) if (REVIEW_STATES.includes(raw[key])) out[key] = raw[key];
  return Object.keys(out).length ? out : undefined;
}

/** A harness report about one of its chats with known fields only, or undefined when unusable. */
export function normalizeSession(raw) {
  const origin = normalizeOrigin(raw);
  if (!origin?.id || !Object.hasOwn(HARNESSES, origin.harness) || !SESSION_EVENTS.includes(raw.event)) return undefined;
  const out = { ...origin, event: raw.event };
  for (const key of ["folder", "model", "effort", "prompt"]) {
    const value = text(raw[key], LIMITS[key]);
    if (value !== undefined) out[key] = value;
  }
  // A path that is too long is dropped, never shortened.
  if (typeof raw.transcript === "string" && raw.transcript && raw.transcript.length <= LIMITS.path) out.transcript = raw.transcript;
  if (typeof raw.at === "number" && Number.isFinite(raw.at)) out.at = raw.at;
  const review = normalizeReview(raw.review);
  if (review) out.review = review;
  return out;
}

export function windowPaths(stateDir) {
  const dir = join(stateDir, "run", "harness-hub");
  return {
    dir,
    record: join(dir, "window.json"),
    bounds: join(dir, "bounds.json"),
    log: join(dir, "window.log"),
    lock: join(stateDir, "locks", "harness-hub"),
  };
}

/**
 * Windows can refuse a file operation for a moment while another program holds the file. Retry in short
 * bursts with a wait between them: readers wake on the same clock tick as a writer that only waits, so it
 * could meet the same readers every time.
 */
export function retryWhileBusy(action, isBusy = (err) => BUSY_CODES.has(err?.code)) {
  const deadline = performance.now() + BUSY_LIMIT_MS;
  let burstEnd = performance.now() + BUSY_BURST_MS;
  for (;;) {
    try {
      return action();
    } catch (err) {
      if (!isBusy(err) || performance.now() >= deadline) throw err;
      if (performance.now() < burstEnd) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      burstEnd = performance.now() + BUSY_BURST_MS;
    }
  }
}

// Windows delete sharing lets us move an open record aside. Timestamp the name
// because rename preserves mtime and a crashed writer may leave an old record.
function replaceFile(file, temp) {
  try {
    renameSync(temp, file);
    return;
  } catch (err) {
    if (!BUSY_CODES.has(err?.code)) throw err;
  }
  const aside = join(dirname(file), `.${basename(file)}.${Date.now()}.${process.pid}.${randomBytes(4).toString("hex")}.old`);
  let moved = false;
  try {
    retryWhileBusy(() => {
      if (!moved) {
        try {
          renameSync(file, aside);
          moved = true;
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
      }
      renameSync(temp, file);
    });
  } catch (err) {
    if (moved) {
      try {
        renameSync(aside, file);
      } catch { /* keep the old record aside rather than lose it */ }
    }
    throw err;
  }
  if (moved) {
    try { rmSync(aside, { force: true, maxRetries: 3, retryDelay: 10 }); } catch { /* best effort */ }
  }
}

function replacementInProgress(file) {
  const prefix = `.${basename(file)}.`;
  const now = Date.now();
  try {
    return readdirSync(dirname(file)).some((name) => {
      if (!name.startsWith(prefix) || !name.endsWith(".old")) return false;
      const madeAt = Number(name.slice(prefix.length).split(".")[0]);
      return Number.isFinite(madeAt) && Math.abs(now - madeAt) < REPLACING_MAX_AGE_MS;
    });
  } catch {
    return false;
  }
}

// A reader sees the old or the new file, never half of one. replaceOpen leaves a moment without the file:
// only for files whose readers wait for that, as readAnyRecord does.
export function writeTextFile(file, text, { replaceOpen = false } = {}) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* Windows ignores file modes */ }
    if (replaceOpen) replaceFile(file, temp);
    else retryWhileBusy(() => renameSync(temp, file));
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* keep the original error */ }
    throw err;
  }
}

export function writeJsonFile(file, value, options = {}) {
  writeTextFile(file, JSON.stringify(value, null, 2) + "\n", options);
}

/**
 * The state file, or undefined when it is missing or unusable.
 *   starting  { v, id, state, pid, at }
 *   ready     { v, id, state, pid, port, token, at }
 *   none      { v, id, state, at }                    no usable browser: do not try again for a while
 *   closed    { v, id, state, at, sessions, hubs }    closed by hand; see closedFor
 */
export function readWindowRecord(stateDir) {
  const record = readAnyRecord(stateDir);
  return record?.v === WINDOW_VERSION ? record : undefined;
}

/** The state file of any version, for the few fields that never change: v, id, state and pid. */
export function readAnyRecord(stateDir) {
  const file = windowPaths(stateDir).record;
  try {
    const text = retryWhileBusy(
      () => readFileSync(file, "utf8"),
      // A writer may have put the new record in place, and removed the old one, since this read failed.
      (err) => BUSY_CODES.has(err?.code)
        || (err?.code === "ENOENT" && process.platform === "win32" && (replacementInProgress(file) || existsSync(file))),
    );
    const record = JSON.parse(text);
    return isPlainObject(record) ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Apps restart one by one after an update, so hubs of two versions can run side by side. The window of
 * the later version stays, and older hubs leave it alone: otherwise both would keep replacing each other.
 */
export function newerWindowRuns(stateDir, isAlive) {
  const record = readAnyRecord(stateDir);
  return Number(record?.v) > WINDOW_VERSION && ["starting", "ready"].includes(record.state) && isAlive(record.pid);
}

export function writeWindowRecord(stateDir, record) {
  const { dir, record: file } = windowPaths(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows ignores folder modes */ }
  writeJsonFile(file, record, { replaceOpen: true });
}

/**
 * Whether the user closed the window while this chat or hub was already in it, so it must not open
 * it again. `kind` is "prompt" for a prompt the user just sent and "call" for a helper call.
 */
export function closedFor(record, who, { kind, reopen, now = Date.now() } = {}) {
  if (record?.state !== "closed" || now - Number(record.at ?? 0) > CLOSED_MAX_AGE_MS) return false;
  if (kind === "prompt" && reopen === "prompt") return false;
  // A hub or process can serve several chats, so they only decide when the chat itself is unknown.
  if (!who.id && who.hub && Array.isArray(record.hubs) && record.hubs.includes(who.hub)) return true;
  if (!Array.isArray(record.sessions)) return false;
  // After /clear, Claude Code's hub still names the old chat in its calls, but its process is the same.
  const byProcess = kind === "call" && who.harness === "claude" && Boolean(who.pid);
  return record.sessions.some((session) => {
    if (session?.harness !== who.harness) return false;
    if (byProcess && session.pid === who.pid) return true;
    return who.id ? session.id === who.id : Boolean(who.pid) && session.pid === who.pid;
  });
}
