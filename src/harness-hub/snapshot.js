// Short-lived, sanitized restart snapshot kept under the hub state directory. It holds only
// active/idle session metadata and public process inventory records: never prompts,
// transcripts, command lines or full paths. All failures are contained by the caller.
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { windowPaths, writeTextFile } from "./protocol.js";
import { sanitizeRestoredSession, sanitizeSessionSnapshot } from "./sessions.js";
import { INVENTORY_LIMIT, sanitizeInventoryRecord } from "./process-inventory.js";

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
export const SNAPSHOT_LIMITS = Object.freeze({
  sessions: 30,
  processes: INVENTORY_LIMIT,
  bytes: 256 * 1024,
});
const FUTURE_SKEW_MS = 60 * 1000;

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Exact location of the restart snapshot for a hub state directory. */
export function snapshotPath(stateDir) {
  return join(windowPaths(stateDir).dir, "snapshot.json");
}

function clampCount(value, fallback) {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(value, fallback);
}

function persistentDescription(record) {
  if (record.source === "mcp") {
    return record.status === "working" ? "Working · connected to Hub" : "Idle · connected to Hub";
  }
  return "Running externally · activity unavailable";
}

/** Build the bounded, sanitized payload that may be persisted. */
export function buildSnapshot({
  sessions = [],
  processes = [],
  now = Date.now(),
  limits = SNAPSHOT_LIMITS,
} = {}) {
  const savedAt = finiteNumber(now) ?? Date.now();
  const sessionLimit = clampCount(limits?.sessions, SNAPSHOT_LIMITS.sessions);
  const processLimit = clampCount(limits?.processes, SNAPSHOT_LIMITS.processes);
  const cleanSessions = [];
  const seenKeys = new Set();
  for (const raw of Array.isArray(sessions) ? sessions : []) {
    if (cleanSessions.length >= sessionLimit) break;
    const clean = sanitizeSessionSnapshot(raw);
    if (!clean || seenKeys.has(clean.key)) continue;
    seenKeys.add(clean.key);
    cleanSessions.push(clean);
  }
  const cleanProcesses = [];
  const seenIds = new Set();
  const seenPids = new Set();
  for (const raw of Array.isArray(processes) ? processes : []) {
    if (cleanProcesses.length >= processLimit) break;
    const clean = sanitizeInventoryRecord(raw);
    if (!clean) continue;
    if (seenIds.has(clean.id) || (clean.pid && seenPids.has(clean.pid))) continue;
    seenIds.add(clean.id);
    if (clean.pid) seenPids.add(clean.pid);
    // Live progress may quote commands or paths. Persist only a generic status description.
    clean.description = persistentDescription(clean);
    // Which chats and helpers a program runs is known again as soon as it reports.
    delete clean.chats;
    delete clean.calls;
    clean.lastSeenAt = clean.lastSeenAt ?? savedAt;
    cleanProcesses.push(clean);
  }
  return { v: SNAPSHOT_VERSION, savedAt, sessions: cleanSessions, processes: cleanProcesses };
}

/** Atomically write a snapshot under the state directory. Throws on failure. */
export function writeSnapshot(stateDir, snapshot, { limits = SNAPSHOT_LIMITS } = {}) {
  if (typeof stateDir !== "string" || !stateDir) throw new Error("A state directory is required.");
  const maxBytes = clampCount(limits?.bytes, SNAPSHOT_LIMITS.bytes);
  const text = JSON.stringify(snapshot, null, 2) + "\n";
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) throw new Error("Snapshot is too large.");
  writeTextFile(snapshotPath(stateDir), text);
}

/** Read and validate a fresh snapshot, or undefined when missing, stale or unusable. */
export function readSnapshot(stateDir, {
  now = Date.now(),
  maxAgeMs = SNAPSHOT_TTL_MS,
  limits = SNAPSHOT_LIMITS,
} = {}) {
  try {
    if (typeof stateDir !== "string" || !stateDir) return undefined;
    const t = finiteNumber(now) ?? Date.now();
    const maxAge = finiteNumber(maxAgeMs) ?? SNAPSHOT_TTL_MS;
    const maxBytes = clampCount(limits?.bytes, SNAPSHOT_LIMITS.bytes);
    const file = snapshotPath(stateDir);
    const link = lstatSync(file);
    if (!link.isFile() || link.isSymbolicLink() || link.size > maxBytes) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (parsed.v !== SNAPSHOT_VERSION) return undefined;
    const savedAt = finiteNumber(parsed.savedAt);
    if (savedAt === undefined) return undefined;
    if (t - savedAt > maxAge || savedAt > t + FUTURE_SKEW_MS) return undefined;
    const sessionLimit = clampCount(limits?.sessions, SNAPSHOT_LIMITS.sessions);
    const processLimit = clampCount(limits?.processes, SNAPSHOT_LIMITS.processes);
    const sessions = [];
    const seenKeys = new Set();
    for (const raw of Array.isArray(parsed.sessions) ? parsed.sessions : []) {
      if (sessions.length >= sessionLimit) break;
      const clean = sanitizeRestoredSession(raw, { at: t, maxAgeMs: maxAge });
      if (!clean || seenKeys.has(clean.key)) continue;
      seenKeys.add(clean.key);
      sessions.push(clean);
    }
    const processes = [];
    const seenIds = new Set();
    const seenPids = new Set();
    for (const raw of Array.isArray(parsed.processes) ? parsed.processes : []) {
      if (processes.length >= processLimit) break;
      const clean = sanitizeInventoryRecord(raw);
      if (!clean || clean.lastSeenAt === undefined) continue;
      if (t - clean.lastSeenAt > maxAge || clean.lastSeenAt > t + FUTURE_SKEW_MS) continue;
      if (seenIds.has(clean.id) || (clean.pid && seenPids.has(clean.pid))) continue;
      clean.description = persistentDescription(clean);
      seenIds.add(clean.id);
      if (clean.pid) seenPids.add(clean.pid);
      processes.push(clean);
    }
    return { savedAt, sessions, processes };
  } catch {
    return undefined;
  }
}

/** Remove the snapshot after a clean manual/auto close; never throws. */
export function removeSnapshot(stateDir) {
  try {
    if (typeof stateDir !== "string" || !stateDir) return;
    rmSync(snapshotPath(stateDir), { force: true });
  } catch { /* best effort */ }
}
