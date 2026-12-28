// Machine-wide coordination between hub processes: a short mutex, the in-flight call cap and
// folder edit locks. Every check-then-write happens under the mutex, so two hubs starting a call at
// the same moment cannot both slip past a limit.
import { randomUUID } from "node:crypto";
import {
  linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The mutex is held for a few file operations, so one older than MUTEX_STALE_MS belongs to a hub
// that stalled or died. Waiters wait longer than that, so a dead holder can always be outwaited.
const MUTEX_STALE_MS = 3000;
const MUTEX_WAIT_MS = 10000;
// No call outlives the 5400-second timeout cap, so a slot or edit lock older than this is stale even
// if Windows has handed its hub's pid to an unrelated process.
export const LOCK_MAX_AGE_MS = 2 * 3600 * 1000;
// Windows reports a file that is being deleted (or scanned) as EPERM/EACCES/EBUSY: wait, don't fail.
const BUSY = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

export function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function ageMs(path) {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

// Owner files are named "<hub pid>-<unique>.json".
function ownerPid(name) {
  return Number.parseInt(name.split("-")[0], 10);
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

// Break the mutex if its holder died or stalled. It is moved aside first and checked, so a breaker
// that lost a race to another breaker puts back the fresh mutex instead of deleting it.
function breakStale(path) {
  const seen = readText(path);
  const age = ageMs(path);
  if (seen === undefined || age === undefined) return;
  const pid = Number.parseInt(seen.split(":")[0], 10);
  const dead = seen.includes(":") && !isAlive(pid);
  if (!dead && age <= MUTEX_STALE_MS) return;
  const aside = `${path}.${process.pid}.${randomUUID()}.stale`;
  try {
    renameSync(path, aside);
  } catch {
    return; // someone else broke or released it
  }
  if (readText(aside) !== seen) {
    try { linkSync(aside, path); } catch { /* the slot was taken again meanwhile */ }
  }
  rmSync(aside, { force: true });
}

/** Run fn while holding the machine-wide hub mutex in `dir`. Never blocks the event loop. */
export async function withMutex(dir, fn) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "hub.mutex");
  const mine = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + MUTEX_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(path, mine, { flag: "wx" });
      break;
    } catch (err) {
      if (!BUSY.has(err.code)) throw err;
      if (err.code === "EEXIST") breakStale(path);
      if (Date.now() > deadline) throw new Error("agent-hub could not take its coordination lock. Try again.");
      await delay(10 + Math.random() * 20);
    }
  }
  try {
    return await fn();
  } finally {
    // Only while it is still ours: another hub may break it and take its own before a busy file lets go.
    removeSoon(path, () => readText(path) === mine);
  }
}

// --- in-flight calls: one file per running call, named after the hub process that owns it ---

function stale(path, name) {
  const age = ageMs(path);
  return !isAlive(ownerPid(name)) || (age !== undefined && age > LOCK_MAX_AGE_MS);
}

function countInFlight(slotDir) {
  mkdirSync(slotDir, { recursive: true });
  let count = 0;
  for (const file of readdirSync(slotDir, { withFileTypes: true })) {
    // The folder also holds files that are no slots, such as pipeline-roots.json.
    if (!file.isFile() || !/^\d+-.+\.json$/.test(file.name)) continue;
    const path = join(slotDir, file.name);
    if (stale(path, file.name)) rmSync(path, { force: true }); // left behind by a hub that crashed
    else count++;
  }
  return count;
}

/**
 * Count running calls and register this one atomically.
 * Resolves { release } on success or { running } when `max` calls are already running.
 */
export function takeSlot({ lockDir, slotDir, max, callId, info }) {
  return withMutex(lockDir, () => {
    const running = countInFlight(slotDir);
    if (running >= max) return { running };
    const file = join(slotDir, `${process.pid}-${callId}.json`);
    writeFileSync(file, JSON.stringify({ ...info, since: new Date().toISOString() }));
    return { release: () => removeSoon(file) };
  });
}

// --- edit locks: at most one editing helper per folder tree on this machine ---

// The real path, so 8.3 short names, junctions and symlinks cannot hide that two folders are one.
// A folder that does not exist yet is resolved through its nearest existing parent. Windows
// long-path prefixes are dropped so \\?\C:\x and C:\x compare equal.
// Releasing must never throw out of a caller's finally block. On Windows a scanner can hold the file
// for a moment (EBUSY/EPERM); keep trying in the background, since a lock file left by a live hub
// would block its folder until the age cap.
function removeSoon(file, isOurs = () => true, attempt = 0) {
  if (!isOurs()) return;
  try {
    rmSync(file, { force: true });
  } catch {
    const retryMs = attempt < 3 ? 50 : 500;
    if (attempt < 23) setTimeout(() => removeSoon(file, isOurs, attempt + 1), retryMs).unref?.();
  }
}

export function canonical(folder) {
  const rest = [];
  let found;
  for (let full = resolve(folder); ;) {
    try {
      found = join(realpathSync.native(full), ...rest);
      break;
    } catch {
      const parent = dirname(full);
      if (parent === full) {
        found = resolve(folder);
        break;
      }
      rest.unshift(basename(full));
      full = parent;
    }
  }
  if (found.startsWith("\\\\?\\UNC\\")) return "\\\\" + found.slice(8);
  if (found.startsWith("\\\\?\\")) return found.slice(4);
  return found;
}

function folderKey(folder) {
  const full = canonical(folder);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** True when one folder contains the other (or they are the same). */
export function overlaps(a, b) {
  const x = folderKey(a), y = folderKey(b);
  return inside(x, y) || inside(y, x);
}

/**
 * Take the edit lock for `folder`. A lock on the same folder, a parent or a child blocks it, unless
 * it belongs to a call that started this helper (`inheritedTokens`, nearest last), which is waiting
 * on us. `token` lets a persistent worker keep one token across its turns.
 * Resolves { token, release } on success or { holder } describing the call that is editing.
 */
export function takeEditLock({ lockDir, folder, info, inheritedTokens = [], token = randomUUID() }) {
  const editDir = join(lockDir, "edits");
  const ancestors = new Set(inheritedTokens.filter(Boolean));
  return withMutex(lockDir, () => {
    mkdirSync(editDir, { recursive: true });
    for (const name of readdirSync(editDir)) {
      const path = join(editDir, name);
      if (stale(path, name)) {
        rmSync(path, { force: true });
        continue;
      }
      let lock;
      try {
        lock = JSON.parse(readFileSync(path, "utf8"));
      } catch (err) {
        if (err.code === "ENOENT") continue; // released meanwhile
        // Its hub is alive but the file can't be read right now (antivirus, sharing violation).
        // Assume it is held rather than risk two editors.
        return { holder: { agent: "another helper", caller: "unknown", folder: "an overlapping folder", since: "just now" } };
      }
      if (!overlaps(lock.folder, folder)) continue;
      if (ancestors.has(lock.token)) continue;
      return { holder: lock };
    }
    const file = join(editDir, `${process.pid}-${randomUUID()}.json`);
    writeFileSync(file, JSON.stringify({ ...info, pid: process.pid, token, folder: canonical(folder), since: new Date().toISOString() }));
    return { token, release: () => removeSoon(file) };
  });
}
