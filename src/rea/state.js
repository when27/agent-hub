// State, version validation and the per-install lock of the optional REA integration.
// Only Node.js built-ins are used here so the update manager can load this without npm packages.
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { REA_CLIENT_IDS, REA_DEFAULT_VERSION, REA_MIN_NODE_24 } from "./constants.js";

const STATE_SCHEMA = 1;
const UNFINISHED_LOCK_MS = 5000;

export function reaRoot(stateDir) {
  return join(stateDir, "local", "rea");
}

export function versionsDir(stateDir) {
  return join(reaRoot(stateDir), "versions");
}

export function cacheDir(stateDir) {
  return join(reaRoot(stateDir), "cache");
}

export function backupsDir(stateDir) {
  return join(reaRoot(stateDir), "backups");
}

export function statePath(stateDir) {
  return join(reaRoot(stateDir), "state.json");
}

export function lockPath(stateDir) {
  return join(reaRoot(stateDir), "rea.lock");
}

/** Exact X.Y.Z only. Rejects tags such as @latest, ranges, pre-releases and path text. */
export function parseSemver(text) {
  if (typeof text !== "string") return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch };
}

export function compareSemver(a, b) {
  const left = typeof a === "string" ? parseSemver(a) : a;
  const right = typeof b === "string" ? parseSemver(b) : b;
  if (!left || !right) throw new Error("Cannot compare invalid semantic versions.");
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  return 0;
}

export function validateReaVersion(version) {
  if (typeof version !== "string") {
    throw new Error(`Invalid REA version. Use an exact X.Y.Z version such as ${REA_DEFAULT_VERSION}.`);
  }
  const trimmed = version.trim();
  if (!parseSemver(trimmed)) {
    const shown = version.length > 40 ? version.slice(0, 40) : version;
    throw new Error(`Invalid REA version "${shown}". Use an exact X.Y.Z version such as ${REA_DEFAULT_VERSION}.`);
  }
  return trimmed;
}

function parseNodeVersion(text) {
  if (typeof text !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(text.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Node 24 needs 24.22.1 or newer; Node 25 and newer work; older Node releases do not. */
export function checkNodeCompatibility(nodeVersion = process.versions.node) {
  const parsed = parseNodeVersion(String(nodeVersion));
  const required = REA_MIN_NODE_24.join(".");
  const version = String(nodeVersion);
  const message = "For Node 24, REA requires 24.22.1 or newer. Leave the Hub's private Node installation alone.";
  if (!parsed) {
    return { ok: false, version, required, message: `Could not read the Node.js version (${version}). ${message}` };
  }
  const isOk = parsed.major > 24
    || (parsed.major === 24 && compareSemver(parsed, { major: 24, minor: 22, patch: 1 }) >= 0);
  if (isOk) {
    return {
      ok: true,
      version,
      required,
      message: parsed.major === 24
        ? `Node.js ${version} is compatible with REA.`
        : `Node.js ${version} is compatible with REA (Node 24 needs ${required} or newer).`,
    };
  }
  return {
    ok: false,
    version,
    required,
    message: `REA requires Node.js ${required} or newer (Node 25 and newer also work); this computer has ${version}. ${message}`,
  };
}

export function defaultReaState() {
  return {
    schema: STATE_SCHEMA,
    enabled: false,
    managedBy: "none",
    activeVersion: null,
    previousVersion: null,
    pinnedVersion: null,
    autoUpdate: true,
    installedVersions: [],
    managedClients: [],
    capabilities: null,
    providers: [],
    lastCheckAt: null,
    lastAutoSpawnAt: null,
    pendingActivation: null,
    pendingInstall: null,
    pendingReview: null,
    rejectedVersions: [],
    lastError: null,
    licensePresent: false,
  };
}

function stringList(value) {
  return Array.isArray(value) ? [...new Set(value.filter((item) => typeof item === "string" && item))] : [];
}

function normalizePendingInstall(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.version !== "string" || !parseSemver(raw.version)) return null;
  const out = {
    version: raw.version,
    pin: raw.pin === true,
    preservePinning: raw.preservePinning === true,
    clients: stringList(raw.clients).filter((id) => REA_CLIENT_IDS.includes(id)),
  };
  if (typeof raw.autoUpdate === "boolean") out.autoUpdate = raw.autoUpdate;
  return out;
}

function normalizeReaState(raw) {
  const base = defaultReaState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const stringOrNull = (value) => (typeof value === "string" && value ? value : null);
  const numberOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    ...base,
    enabled: raw.enabled === true,
    managedBy: ["hub", "user", "none"].includes(raw.managedBy) ? raw.managedBy : "none",
    activeVersion: stringOrNull(raw.activeVersion),
    previousVersion: stringOrNull(raw.previousVersion),
    pinnedVersion: stringOrNull(raw.pinnedVersion),
    autoUpdate: raw.autoUpdate !== false,
    installedVersions: stringList(raw.installedVersions),
    managedClients: Array.isArray(raw.managedClients)
      ? raw.managedClients.filter((item) => item && typeof item === "object"
        && typeof item.client === "string" && REA_CLIENT_IDS.includes(item.client)
        && typeof item.file === "string" && Boolean(item.file))
      : [],
    capabilities: raw.capabilities && typeof raw.capabilities === "object" && !Array.isArray(raw.capabilities)
      ? raw.capabilities
      : null,
    providers: Array.isArray(raw.providers) ? raw.providers.filter((item) => item && typeof item === "object") : [],
    lastCheckAt: numberOrNull(raw.lastCheckAt),
    lastAutoSpawnAt: numberOrNull(raw.lastAutoSpawnAt),
    pendingActivation: stringOrNull(raw.pendingActivation),
    pendingInstall: normalizePendingInstall(raw.pendingInstall),
    pendingReview: raw.pendingReview && typeof raw.pendingReview === "object" ? raw.pendingReview : null,
    rejectedVersions: stringList(raw.rejectedVersions),
    lastError: stringOrNull(raw.lastError),
    licensePresent: raw.licensePresent === true,
  };
}

export function readReaState(stateDir) {
  const file = statePath(stateDir);
  try {
    const text = readFileSync(file, "utf8");
    if (!text.trim()) return defaultReaState();
    return normalizeReaState(JSON.parse(text));
  } catch (error) {
    if (error?.code === "ENOENT") return defaultReaState();
    return { ...defaultReaState(), lastError: "The REA state file could not be read." };
  }
}

function retryWhileInUse(change) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return change();
    } catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

/** Atomic file write: new file, flush, then rename over the old one. */
export function writeAtomicFile(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, data, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    retryWhileInUse(() => renameSync(tmp, file));
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { rmSync(tmp, { force: true }); } catch { /* already renamed or gone */ }
  }
}

/** Atomic state write: new file, flush, then rename over the old one. */
export function writeReaState(stateDir, state) {
  writeAtomicFile(statePath(stateDir), JSON.stringify(normalizeReaState(state), null, 2) + "\n");
}

function defaultIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function lockedError() {
  const locked = new Error("Another REA operation is already running.");
  locked.code = "REA_LOCKED";
  return locked;
}

function readLockOwner(file) {
  try {
    const owner = JSON.parse(readFileSync(file, "utf8"));
    if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.at === "number") return owner;
  } catch { /* unreadable or half-written lock */ }
  return null;
}

function releaseReaLockFile(file, value) {
  try {
    if (readFileSync(file, "utf8") === value) retryWhileInUse(() => rmSync(file, { force: true }));
  } catch { /* another process already replaced or removed the stale lock */ }
}

/**
 * Acquires the per-install lock file and returns a handle with `release()`.
 * A lock owned by a live process is never unlinked, and a half-written lock is left alone briefly.
 */
export function tryAcquireReaLock(stateDir, { now = Date.now, isAlive = defaultIsAlive } = {}) {
  const file = lockPath(stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const value = JSON.stringify({ pid: process.pid, at: now(), token: randomUUID() });
  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt += 1) {
    try {
      writeFileSync(file, value, { flag: "wx", mode: 0o600 });
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const owner = readLockOwner(file);
      if (owner) {
        if (isAlive(owner.pid)) throw lockedError();
        // A dead process left its lock behind; its owner is not alive, so it is safe to clear.
      } else {
        // A half-written lock is left alone for a moment; an older broken one is cleared.
        let age = Number.POSITIVE_INFINITY;
        try { age = Math.abs(now() - statSync(file).mtimeMs); } catch { /* already gone */ }
        if (age < UNFINISHED_LOCK_MS) throw lockedError();
      }
      try { unlinkSync(file); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  if (!acquired) throw lockedError();
  return { file, value, release: () => releaseReaLockFile(file, value) };
}

/** True when another live process currently holds the REA install lock. */
export function isReaLockHeld(stateDir, { isAlive = defaultIsAlive, ignorePid = process.pid } = {}) {
  const file = lockPath(stateDir);
  try {
    const text = readFileSync(file, "utf8");
    const owner = JSON.parse(text);
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
    if (owner.pid === ignorePid) return false;
    return isAlive(owner.pid);
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

/**
 * Runs `fn` while holding the per-install lock file. A lock held by a live process is never broken;
 * a dead process or an unfinished lock is cleared so the next launch can continue.
 */
export async function withReaLock(stateDir, fn, { now = Date.now, isAlive = defaultIsAlive } = {}) {
  const lock = tryAcquireReaLock(stateDir, { now, isAlive });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}
