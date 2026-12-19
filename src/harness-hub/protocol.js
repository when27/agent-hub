// What hubs, hooks and the Harness Hub window agree on: names, limits, the state file that says
// where the window listens, and the report a harness sends about one of its chats.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const WINDOW_VERSION = 2;
export const CLOSED_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** The harnesses the window recognises, by AGENT_HUB_CALLER name. */
export const HARNESSES = Object.freeze({
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  deepseek: "DeepSeek Harness",
});

/** What a helper does for the main agent. The main agent itself is always the architect. */
export const ROLES = Object.freeze(["reader", "planner", "implementor", "auditor"]);

export const SESSION_EVENTS = Object.freeze(["prompt", "active", "stop"]);

const LIMITS = Object.freeze({ id: 128, folder: 120, model: 120, effort: 40, prompt: 20000, path: 4096 });

// Elsewhere these codes mean a real problem that waiting does not solve.
const BUSY_CODES = new Set(process.platform === "win32" ? ["EPERM", "EACCES", "EBUSY"] : []);
const BUSY_LIMIT_MS = 250; // this blocks the thread, also in hooks and in the hub
const BUSY_BURST_MS = 5;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(harness)) return undefined;
  const out = { harness };
  // An id is compared, so a shortened one would be wrong rather than incomplete.
  if (typeof raw.id === "string" && raw.id && raw.id.length <= LIMITS.id) out.id = raw.id;
  const pid = processId(raw.pid);
  if (pid) out.pid = pid;
  return out;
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
  return out;
}

export function windowPaths(stateDir) {
  const dir = join(stateDir, "run", "harness-hub");
  return {
    dir,
    record: join(dir, "window.json"),
    bounds: join(dir, "bounds.json"),
    lock: join(stateDir, "locks", "harness-hub"),
  };
}

/**
 * Windows refuses to replace a file while another process has it open, and to open it while it is being
 * replaced. Both last well under a millisecond, so try again instead of losing the window. Trying at
 * once matters: Windows wakes all waiting programs on the same clock tick, so a writer that only waits
 * between tries can meet the same readers every time. A wait after each short burst spares the processor
 * when something, such as a virus scanner, holds the file for longer.
 */
function retryWhileBusy(action) {
  const deadline = performance.now() + BUSY_LIMIT_MS;
  let burstEnd = performance.now() + BUSY_BURST_MS;
  for (;;) {
    try {
      return action();
    } catch (err) {
      if (!BUSY_CODES.has(err?.code) || performance.now() >= deadline) throw err;
      if (performance.now() < burstEnd) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      burstEnd = performance.now() + BUSY_BURST_MS;
    }
  }
}

/** Write JSON so that a reader sees the old or the new file, never half of one. */
export function writeJsonFile(file, value) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(temp, 0o600); } catch { /* Windows ignores file modes */ }
    retryWhileBusy(() => renameSync(temp, file));
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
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
  try {
    const record = JSON.parse(retryWhileBusy(() => readFileSync(windowPaths(stateDir).record, "utf8")));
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
  writeJsonFile(file, record);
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
