import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAlive } from "../locks.js";
import { assertContained, readBoundedFile } from "./run.js";

export const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;
export const MIN_LOCK_TTL_MS = 5000;
export const MAX_LOCK_TTL_MS = 60 * 60 * 1000;
export const RUN_LOCK_STALE_MS = 3000;
export const RUN_MUTEX_FILENAME = ".run.mutex";

const RUN_LOCK_WAIT_MS = 10_000;
const WORKER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const RESERVED_WINDOWS_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);
const MUTEX_BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const heldRunLocks = new Map();

function createError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function currentTime(now) {
  if (typeof now === "function") return now();
  return Number.isFinite(now) ? now : Date.now();
}

function invalidPath(message) {
  return createError("INVALID_PATH", message);
}

function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function lockKey(runDir) {
  const resolved = path.resolve(runDir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Path of the cross-process mutex file for one run directory. */
export function runMutexPath(runDir) {
  return path.join(runDir, RUN_MUTEX_FILENAME);
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function breakStaleRunMutex(filePath) {
  const seen = readText(filePath);
  if (seen === undefined) return;
  let age;
  try {
    age = Date.now() - fs.statSync(filePath).mtimeMs;
  } catch {
    return;
  }
  const pid = Number.parseInt(seen.split(":")[0], 10);
  const dead = seen.includes(":") && !isAlive(pid);
  if (!dead && age <= RUN_LOCK_STALE_MS) return;
  const aside = `${filePath}.${process.pid}.${randomUUID()}.stale`;
  try {
    fs.renameSync(filePath, aside);
  } catch {
    return; // someone else broke or released it
  }
  if (readText(aside) !== seen) {
    try { fs.linkSync(aside, filePath); } catch { /* the mutex was taken again meanwhile */ }
  }
  try { fs.rmSync(aside, { force: true }); } catch { /* best effort */ }
}

/**
 * Run a synchronous read-modify-write against one run directory while holding its file mutex.
 * The mutex is re-entrant inside this process so nested helpers such as releaseFolderLock work.
 */
export function withRunLock(runDir, fn) {
  if (typeof fn !== "function") {
    throw createError("INVALID_ARGUMENT", "withRunLock requires a callback function.");
  }
  if (typeof runDir !== "string" || !runDir.trim()) {
    throw createError("INVALID_RUN_DIR", "runDir must be a non-empty string.");
  }
  const key = lockKey(runDir);
  const depth = heldRunLocks.get(key) ?? 0;
  if (depth > 0) {
    heldRunLocks.set(key, depth + 1);
    try {
      return fn();
    } finally {
      const next = heldRunLocks.get(key) ?? 0;
      if (next <= 1) heldRunLocks.delete(key);
      else heldRunLocks.set(key, next - 1);
    }
  }

  let stat;
  try {
    stat = fs.statSync(runDir);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw createError("RUN_NOT_FOUND", `Run directory not found: ${runDir}.`);
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw createError("INVALID_RUN_DIR", `Run path is not a directory: ${runDir}.`);
  }

  const mutexFile = runMutexPath(runDir);
  assertContained(runDir, mutexFile);
  const mine = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + RUN_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(mutexFile, mine, { flag: "wx" });
      break;
    } catch (error) {
      if (!MUTEX_BUSY_CODES.has(error.code)) throw error;
      if (error.code === "EEXIST") breakStaleRunMutex(mutexFile);
      if (Date.now() > deadline) {
        throw createError("RUN_LOCK_TIMEOUT", `Could not take the run lock for ${runDir}.`);
      }
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }

  heldRunLocks.set(key, 1);
  try {
    return fn();
  } finally {
    heldRunLocks.delete(key);
    if (readText(mutexFile) === mine) {
      try { fs.rmSync(mutexFile, { force: true }); } catch { /* best effort */ }
    }
  }
}

export function normalizeScopePath(rawPath) {
  if (typeof rawPath !== "string") throw invalidPath("Scope path must be a string.");
  if (CONTROL_CHARS_PATTERN.test(rawPath)) throw invalidPath("Scope path contains NUL or control characters.");
  let value = rawPath.trim();
  if (!value) throw invalidPath("Scope path must not be empty.");
  value = value.replace(/\\/g, "/").replace(/\/+/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    throw invalidPath("Scope path must be a relative project path.");
  }
  while (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  if (!value) throw invalidPath("Scope path must not be empty.");
  if (value === ".") return ".";

  const segments = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") throw invalidPath("Scope path must not contain '..' traversal segments.");
    if (/[. ]$/.test(segment)) {
      throw invalidPath("Scope path segments must not end with dots or spaces.");
    }
    if (segment.includes(":")) {
      throw invalidPath("Scope path must not contain alternate data streams.");
    }
    const lowered = segment.toLowerCase();
    if (lowered === "temporary" || lowered === ".git") {
      throw invalidPath("Scope path must not touch temporary/ or .git/.");
    }
    const deviceName = segment.split(".")[0].trimEnd().toUpperCase();
    if (RESERVED_WINDOWS_NAMES.has(deviceName)) {
      throw invalidPath("Scope path must not use a Windows reserved device name.");
    }
    segments.push(segment);
  }
  if (!segments.length) throw invalidPath("Scope path must not be empty.");
  return segments.join("/");
}

// macOS volumes ignore letter case too, unless they were formatted otherwise.
export const IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";

export function pathsOverlap(a, b, { caseInsensitive = IGNORES_CASE } = {}) {
  const leftRaw = normalizeScopePath(a);
  const rightRaw = normalizeScopePath(b);
  if (leftRaw === "." || rightRaw === ".") return true;
  const left = caseInsensitive ? leftRaw.toLowerCase() : leftRaw;
  const right = caseInsensitive ? rightRaw.toLowerCase() : rightRaw;
  if (left === right) return true;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** One-way containment: true only when childPath equals or is inside parentScope. */
export function isDescendantPath(parentScope, childPath, { caseInsensitive = IGNORES_CASE } = {}) {
  const parent = normalizeScopePath(parentScope);
  const child = normalizeScopePath(childPath);
  if (parent === ".") return true;
  if (child === ".") return false;
  const left = caseInsensitive ? parent.toLowerCase() : parent;
  const right = caseInsensitive ? child.toLowerCase() : child;
  return right === left || right.startsWith(`${left}/`);
}

export function atomicWriteText(filePath, contents) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, contents, "utf8");
    fs.renameSync(temp, filePath);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup; the original error is more useful.
    }
    throw error;
  }
}

export function atomicWriteJson(filePath, value) {
  atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function locksFilePath(runDir) {
  return path.join(runDir, "locks.json");
}

function runJsonFilePath(runDir) {
  return path.join(runDir, "run.json");
}

function loadLocks(runDir) {
  const file = locksFilePath(runDir);
  assertContained(runDir, file);
  let raw;
  try {
    raw = readBoundedFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, locks: [] };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw createError("INVALID_LOCKS", "locks.json is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.locks)) {
    throw createError("INVALID_LOCKS", "locks.json must contain a locks array.");
  }
  return { version: 1, locks: parsed.locks.filter(lock => lock && typeof lock === "object" && !Array.isArray(lock)) };
}

function writeLocks(runDir, locks) {
  const file = locksFilePath(runDir);
  assertContained(runDir, file);
  atomicWriteJson(file, { version: 1, locks });
}

export function readLocks(runDir, { now = Date.now } = {}) {
  const { locks } = loadLocks(runDir);
  const at = currentTime(now);
  const active = [];
  const expired = [];
  for (const lock of locks) {
    if (at > lock.expiresAt) expired.push(lock);
    else active.push(lock);
  }
  return { active, expired };
}

function pruneExpiredLocksUnsafe(runDir, { now = Date.now } = {}) {
  const partition = readLocks(runDir, { now });
  if (partition.expired.length) writeLocks(runDir, partition.active);
  return partition;
}

export function pruneExpiredLocks(runDir, { now = Date.now } = {}) {
  return withRunLock(runDir, () => pruneExpiredLocksUnsafe(runDir, { now }));
}

function validateWorkerId(workerId) {
  if (typeof workerId !== "string" || !WORKER_ID_PATTERN.test(workerId)) {
    throw createError("INVALID_WORKER_ID", `Invalid workerId "${String(workerId)}".`);
  }
}

function validateTtl(ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs < MIN_LOCK_TTL_MS || ttlMs > MAX_LOCK_TTL_MS) {
    throw createError("INVALID_TTL", `ttlMs must be between ${MIN_LOCK_TTL_MS} and ${MAX_LOCK_TTL_MS}.`);
  }
  return ttlMs;
}

function assertRunInitialized(runDir) {
  const file = runJsonFilePath(runDir);
  assertContained(runDir, file);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw createError("RUN_NOT_FOUND", `No run.json found in ${runDir}; initialize the run first.`);
    }
    throw error;
  }
  if (stat.isSymbolicLink()) throw createError("SYMLINK_REJECTED", `Refusing symlink run.json: ${file}`);
  if (!stat.isFile()) throw createError("RUN_NOT_FOUND", `No run.json found in ${runDir}; initialize the run first.`);
}

function assertWorkerInRun(runDir, workerId) {
  const file = runJsonFilePath(runDir);
  assertContained(runDir, file);
  let run;
  try {
    run = JSON.parse(readBoundedFile(file));
  } catch (error) {
    if (error.code === "RUN_NOT_FOUND" || error.code === "INVALID_RUN") throw error;
    throw createError("INVALID_RUN", "run.json is not valid JSON.");
  }
  const workers = run && typeof run === "object" && !Array.isArray(run)
    && run.workers && typeof run.workers === "object" && !Array.isArray(run.workers)
    ? run.workers
    : null;
  if (!workers || !Object.hasOwn(workers, workerId)) {
    const limit = Number.isInteger(run?.workerLimit) && run.workerLimit > 0
      ? ` (capacity ${run.workerLimit})`
      : "";
    throw createError("UNKNOWN_WORKER", `Worker "${workerId}" is not part of this run${limit}.`);
  }
}

function updateRunWorkerPaths(runDir, workerId, normalizedPaths, at, owner = "") {
  const file = runJsonFilePath(runDir);
  assertContained(runDir, file);
  let raw;
  try {
    raw = readBoundedFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  let run;
  try {
    run = JSON.parse(raw);
  } catch {
    throw createError("INVALID_RUN", "run.json is not valid JSON.");
  }
  if (!run || typeof run !== "object" || Array.isArray(run)) {
    throw createError("INVALID_RUN", "run.json must contain an object.");
  }
  const workers = run.workers && typeof run.workers === "object" && !Array.isArray(run.workers)
    ? run.workers
    : null;
  const worker = workers ? workers[workerId] : null;
  if (!worker || typeof worker !== "object" || Array.isArray(worker)) return;
  worker.paths = [...normalizedPaths];
  if (typeof worker.status !== "string" || worker.status === "unassigned") worker.status = "pending";
  if (typeof owner === "string" && owner.trim() && (typeof worker.owner !== "string" || !worker.owner.trim())) {
    worker.owner = owner;
  }
  run.updatedAt = at;
  atomicWriteJson(file, run);
}

function validateLeaseToken(existing, leaseToken) {
  if (leaseToken !== undefined && existing.leaseToken !== leaseToken) {
    throw createError("LOCK_TOKEN_MISMATCH", `Lease token does not match the active lock for ${existing.workerId}.`);
  }
}

export function acquireFolderLock(
  runDir,
  {
    workerId,
    paths,
    owner = "",
    ttlMs = DEFAULT_LOCK_TTL_MS,
    now = Date.now,
    allowUninitialized = false,
    leaseToken,
  } = {},
) {
  validateWorkerId(workerId);
  validateTtl(ttlMs);
  if (!Array.isArray(paths) || paths.length === 0) {
    throw createError("INVALID_PATHS", "paths must be a non-empty array.");
  }
  const normalizedPaths = [...new Set(paths.map(normalizeScopePath))];
  if (!allowUninitialized) assertRunInitialized(runDir);

  return withRunLock(runDir, () => {
    if (!allowUninitialized) assertRunInitialized(runDir);
    if (!allowUninitialized) assertWorkerInRun(runDir, workerId);
    const at = currentTime(now);
    const { active, expired } = pruneExpiredLocksUnsafe(runDir, { now: () => at });

    for (const lock of active) {
      if (lock.workerId === workerId) continue;
      const heldPaths = Array.isArray(lock.paths) ? lock.paths : [];
      for (const candidate of normalizedPaths) {
        for (const held of heldPaths) {
          if (pathsOverlap(candidate, held)) {
            throw createError(
              "LOCK_CONFLICT",
              `Folder path "${candidate}" is already locked by ${lock.workerId}.`,
              { holder: { ...lock } },
            );
          }
        }
      }
    }

    const existing = active.find(lock => lock.workerId === workerId);
    if (leaseToken !== undefined && existing) validateLeaseToken(existing, leaseToken);
    const expiresAt = at + ttlMs;
    const token = existing?.leaseToken ?? randomUUID();
    const lock = {
      workerId,
      owner: String(owner ?? ""),
      paths: normalizedPaths,
      leaseToken: token,
      acquiredAt: existing?.acquiredAt ?? at,
      heartbeatAt: at,
      ttlMs,
      expiresAt,
      expiresAtIso: new Date(expiresAt).toISOString(),
    };
    const nextLocks = active.filter(entry => entry.workerId !== workerId);
    nextLocks.push(lock);
    writeLocks(runDir, nextLocks);
    if (!allowUninitialized) updateRunWorkerPaths(runDir, workerId, normalizedPaths, at, owner);
    return { lock, expired };
  });
}

export function heartbeatFolderLock(runDir, { workerId, ttlMs, now = Date.now, leaseToken } = {}) {
  validateWorkerId(workerId);
  return withRunLock(runDir, () => {
    const at = currentTime(now);
    const { active, expired } = pruneExpiredLocksUnsafe(runDir, { now: () => at });
    const index = active.findIndex(lock => lock.workerId === workerId);
    if (index < 0) {
      throw createError("LOCK_NOT_FOUND", `No active lock found for workerId "${workerId}".`);
    }
    const existing = active[index];
    validateLeaseToken(existing, leaseToken);
    const effectiveTtl = ttlMs === undefined
      ? (Number.isFinite(existing.ttlMs) ? existing.ttlMs : DEFAULT_LOCK_TTL_MS)
      : ttlMs;
    validateTtl(effectiveTtl);
    const expiresAt = at + effectiveTtl;
    const lock = {
      ...existing,
      ttlMs: effectiveTtl,
      heartbeatAt: at,
      expiresAt,
      expiresAtIso: new Date(expiresAt).toISOString(),
    };
    active[index] = lock;
    writeLocks(runDir, active);
    return { lock, expired };
  });
}

export function releaseFolderLock(runDir, { workerId, now = Date.now, leaseToken } = {}) {
  validateWorkerId(workerId);
  return withRunLock(runDir, () => {
    const at = currentTime(now);
    const { active, expired } = pruneExpiredLocksUnsafe(runDir, { now: () => at });
    const existing = active.find(lock => lock.workerId === workerId);
    if (existing) validateLeaseToken(existing, leaseToken);
    const nextLocks = active.filter(lock => lock.workerId !== workerId);
    const released = nextLocks.length !== active.length;
    if (released) writeLocks(runDir, nextLocks);
    return { released, active: nextLocks, expired };
  });
}
