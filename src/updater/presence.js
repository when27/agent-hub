// Manager GUI presence records: one small heartbeat file per running manager under the manager
// state directory. Status reads them without a lock, socket or URL; records hold no auth key,
// URL or other secret.
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { isAlive as defaultIsAlive } from "../locks.js";
import { managerHome } from "./platform.js";

export const MANAGER_GUI_SCHEMA = 1;
export const MANAGER_HEARTBEAT_INTERVAL_MS = 30000;
export const MANAGER_HEARTBEAT_STALE_MS = 90000;
const MAX_RECORD_BYTES = 4096;

export function managerPresenceDir(home) {
  return join(managerHome(home), "gui");
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;
}

function positivePid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function safeVersion(value) {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(value)
    ? value
    : "unknown";
}

function writeRecord(file, record) {
  const temp = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  try {
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
  } catch {
    // Presence is diagnostic and must never stop the manager from opening.
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {}
  }
}

/** Start a manager GUI heartbeat record. Returns { file, close }; call close when the server closes. */
export function startManagerPresence({
  home,
  version = "unknown",
  intervalMs = MANAGER_HEARTBEAT_INTERVAL_MS,
  now = Date.now,
} = {}) {
  let dir;
  try {
    dir = managerPresenceDir(home);
  } catch {
    return { file: null, close() {} };
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
  const file = join(dir, `${process.pid}-${randomBytes(8).toString("hex")}.json`);
  const readNow = typeof now === "function" ? now : Date.now;
  const stamp = () => {
    try {
      const value = Number(readNow());
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };
  const startedAt = stamp();
  const record = {
    schema: MANAGER_GUI_SCHEMA,
    pid: process.pid,
    startedAt,
    heartbeatAt: startedAt,
    version: safeVersion(version),
  };
  writeRecord(file, record);
  const delayMs =
    Number.isFinite(intervalMs) && intervalMs > 0
      ? Math.max(1, Math.floor(intervalMs))
      : MANAGER_HEARTBEAT_INTERVAL_MS;
  let closed = false;
  const timer = setInterval(() => {
    if (closed) return;
    record.heartbeatAt = stamp();
    writeRecord(file, record);
  }, delayMs);
  timer.unref?.();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try {
      process.removeListener("exit", cleanup);
    } catch {}
    try {
      fs.rmSync(file, { force: true });
    } catch {}
  };
  try {
    process.once("exit", cleanup);
  } catch {}
  return { file, close: cleanup };
}

/** Read manager GUI presence records without modifying them. */
export function readManagerPresence(
  home,
  { now = Date.now(), isAlive = defaultIsAlive, staleMs = MANAGER_HEARTBEAT_STALE_MS } = {},
) {
  let dir;
  let names;
  try {
    dir = managerPresenceDir(home);
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { state: "stopped", running: 0, stale: 0, invalid: 0, instances: [], warnings: [] };
    }
    return {
      state: "unavailable",
      running: 0,
      stale: 0,
      invalid: 0,
      instances: [],
      warnings: ["Manager GUI status could not be read."],
    };
  }
  const instances = [];
  let running = 0;
  let stale = 0;
  let invalid = 0;
  for (const name of names.filter((entry) => entry.endsWith(".json") && !entry.startsWith(".")).sort()) {
    const path = join(dir, name);
    let stat;
    try {
      stat = fs.lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECORD_BYTES) {
      invalid++;
      continue;
    }
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path, "utf8"));
    } catch {
      invalid++;
      continue;
    }
    if (
      !isPlainObject(data) ||
      data.schema !== MANAGER_GUI_SCHEMA ||
      !positivePid(data.pid) ||
      !isTimestamp(data.startedAt) ||
      !isTimestamp(data.heartbeatAt)
    ) {
      invalid++;
      continue;
    }
    let alive = false;
    try {
      alive = Boolean(isAlive(data.pid));
    } catch {
      alive = false;
    }
    const expired = now - data.heartbeatAt > staleMs;
    const entry = {
      state: "running",
      pid: data.pid,
      startedAt: new Date(data.startedAt).toISOString(),
      heartbeatAt: new Date(data.heartbeatAt).toISOString(),
    };
    const version = safeVersion(data.version);
    if (version !== "unknown") entry.version = version;
    if (!alive) {
      entry.state = "stale";
      entry.reason = "The manager process is not running.";
      stale++;
    } else if (expired) {
      entry.state = "stale";
      entry.reason = "The manager heartbeat expired.";
      stale++;
    } else {
      running++;
    }
    instances.push(entry);
  }
  const warnings = invalid > 0 ? ["A manager presence record could not be read."] : [];
  const state = running > 0 ? "running" : stale > 0 || invalid > 0 ? "stale" : "stopped";
  return { state, running, stale, invalid, instances, warnings };
}
