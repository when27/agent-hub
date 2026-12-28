// Saved call records under <stateDir>/local/history/runs and their content-addressed blobs.
// Run ids are UUIDs; reads accept a unique prefix of at least four characters, but the pattern is
// always checked before an id can become a file path.
import fs from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isAlive, LOCK_MAX_AGE_MS, withMutex } from "../locks.js";
import { isPlainObject, writeJsonFile } from "../harness-hub/protocol.js";
import { normalizeForCompare } from "../gemini-files.js";
import { cacheFileNameFor } from "./checkpoints.js";
import { historyPaths, readHistorySettings } from "./settings.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX_RE = /^[0-9a-f][0-9a-f-]{3,35}$/i;
// Longer than any call may run: copies made at its start belong to no saved run until it ends.
const UNUSED_COPY_MS = 2 * 60 * 60 * 1000;
// Looking through a full history takes seconds, so it is not done after every call.
const PRUNE_EVERY_MS = 10 * 60 * 1000;
const FILES_PER_TURN = 100;
const MB = 1024 * 1024;

function validRun(value) {
  return isPlainObject(value) && value.v === 1 && typeof value.id === "string" && UUID_RE.test(value.id);
}

function readRunFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return validRun(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function listRunFiles(runsDir) {
  try {
    return fs.readdirSync(runsDir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
}

/** The runner keeps one file per running call in run/; a recent copy may still belong to one of them. */
function hasRunningCalls(stateDir, now) {
  const dir = join(stateDir, "run");
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d+-.+\.json$/.test(entry.name)) continue;
    const pid = Number.parseInt(entry.name.split("-")[0], 10);
    if (!isAlive(pid)) continue;
    try {
      if (now() - fs.statSync(join(dir, entry.name)).mtimeMs <= LOCK_MAX_AGE_MS) return true;
    } catch {
      // removed while looking
    }
  }
  return false;
}

function cacheFilesOfRun(run) {
  if (typeof run?.folder !== "string" || !run.folder) return [];
  const names = [cacheFileNameFor(run.folder)];
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(run.folder) : fs.realpathSync(run.folder);
    names.push(cacheFileNameFor(real));
  } catch {
    // the folder is gone, so it has no cache entry left to keep
  }
  return names;
}

function pruneCacheFiles(paths, usedCache) {
  let names = [];
  try { names = fs.readdirSync(paths.cache); } catch { /* no cache yet */ }
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/i.test(name) || usedCache.has(name)) continue;
    try { fs.rmSync(join(paths.cache, name), { force: true }); } catch { /* tried again at the next prune */ }
  }
}

/** `pause` is called for each file, so that a long list can give way to other work. */
async function listBlobFiles(blobsDir, pause) {
  const out = [];
  const stack = [blobsDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /^[0-9a-f]{64}$/.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          out.push({ file: full, name: entry.name, size: stat.size });
        } catch {
          // a blob removed by another prune is simply gone
        }
        await pause();
      }
    }
  }
  return out;
}

function referencedHashes(run) {
  const list = (value) => (Array.isArray(value) ? value : []);
  return [
    ...list(run?.checkpoint?.files).flatMap((change) => [change?.before, change?.after]),
    // Content that a forced undo replaced.
    ...list(run?.replaced).map((entry) => entry?.hash),
  ].filter((hash) => typeof hash === "string");
}

/** Create the history store for one state folder. */
export function createHistory({ stateDir, now = Date.now } = {}) {
  if (typeof stateDir !== "string" || !stateDir) throw new Error("createHistory needs a stateDir.");
  const paths = historyPaths(stateDir);

  function resolveRunFile(id) {
    if (typeof id !== "string" || !PREFIX_RE.test(id)) throw new Error(`Invalid run id: ${JSON.stringify(id)}.`);
    if (id.length === 36 && UUID_RE.test(id)) return join(paths.runs, `${id.toLowerCase()}.json`);
    const prefix = id.toLowerCase();
    const matches = listRunFiles(paths.runs).filter((name) => name.slice(0, -5).toLowerCase().startsWith(prefix));
    if (matches.length === 0) return undefined;
    if (matches.length > 1) throw new Error(`Run id prefix ${JSON.stringify(id)} matches more than one run.`);
    return join(paths.runs, matches[0]);
  }

  async function saveRun(run) {
    if (!isPlainObject(run)) throw new Error("A run must be an object.");
    if (typeof run.id !== "string" || !UUID_RE.test(run.id)) throw new Error("A run needs a UUID id.");
    const file = join(paths.runs, `${run.id.toLowerCase()}.json`);
    // Only the small JSON write happens under the mutex; project scans and copies never do.
    await withMutex(paths.locks, () => {
      writeJsonFile(file, run);
    });
    return run;
  }

  function readRun(id) {
    const file = resolveRunFile(id);
    if (!file) return undefined;
    return readRunFile(file);
  }

  function listRuns({ limit = 50, agent, folder, status } = {}) {
    const max = Number.isInteger(limit) && limit >= 0 ? limit : 50;
    if (max === 0) return [];
    const folderKey = typeof folder === "string" ? normalizeForCompare(folder) : undefined;
    const runs = [];
    for (const name of listRunFiles(paths.runs)) {
      const run = readRunFile(join(paths.runs, name));
      if (!run) continue;
      if (agent !== undefined && run.agent !== agent) continue;
      if (status !== undefined && run.status !== status) continue;
      if (folderKey !== undefined) {
        if (typeof run.folder !== "string" || normalizeForCompare(run.folder) !== folderKey) continue;
      }
      runs.push(run);
    }
    const time = (run) => {
      const parsed = Date.parse(run.at);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    runs.sort((a, b) => time(b) - time(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return runs.slice(0, max);
  }

  async function removeRun(id) {
    const file = resolveRunFile(id);
    if (!file) return false;
    if (!fs.existsSync(file)) return false;
    await withMutex(paths.locks, () => {
      fs.rmSync(file, { force: true });
    });
    return true;
  }

  /** Remove every run file, including damaged ones that listRuns skips. */
  async function removeAll() {
    let removed = 0;
    await withMutex(paths.locks, () => {
      for (const name of listRunFiles(paths.runs)) {
        try {
          fs.rmSync(join(paths.runs, name), { force: true });
          removed += 1;
        } catch {
          // report the count that really went away; a retry can remove the rest
        }
      }
      try {
        fs.rmSync(paths.cache, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
      } catch {
        // prune removes the entries that keep the runs from staying behind
      }
    });
    return removed;
  }

  /** Gives way to other work after some files: a call in this process may be waiting. */
  function pauses() {
    let looked = 0;
    return async () => {
      looked += 1;
      if (looked % FILES_PER_TURN === 0) await nextTurn();
    };
  }

  async function usage() {
    let runs = 0;
    let runBytes = 0;
    for (const name of listRunFiles(paths.runs)) {
      try {
        const stat = fs.statSync(join(paths.runs, name));
        if (!stat.isFile()) continue;
        runs += 1;
        runBytes += stat.size;
      } catch {
        // removed while counting
      }
    }
    const blobs = await listBlobFiles(paths.blobs, pauses());
    const blobBytes = blobs.reduce((sum, blob) => sum + blob.size, 0);
    return { runs, runBytes, blobs: blobs.length, blobBytes, totalBytes: runBytes + blobBytes };
  }

  /**
   * Remove what is over the limits. Reading takes seconds in a full history, so only the removal of runs holds the mutex.
   * With `copiesOnly` every run stays, and unused copies of the last two hours go as well, unless a call runs that may
   * need them.
   */
  async function prune({ copiesOnly = false } = {}) {
    const settings = readHistorySettings(stateDir);
    // Asked before the runs are read: a call that ends later has its copies in one of them.
    const started = now();
    const callsRunning = copiesOnly && hasRunningCalls(stateDir, now);
    const summary = { removedRuns: 0, removedBlobs: 0, keptCopies: 0 };
    const pause = pauses();
    const runEntries = [];
    for (const name of listRunFiles(paths.runs)) {
      const file = join(paths.runs, name);
      const run = readRunFile(file);
      if (!run) continue; // a damaged run file is skipped, never deleted or fatal
      let size = 0;
      try { size = fs.statSync(file).size; } catch { continue; }
      runEntries.push({
        file, hashes: new Set(referencedHashes(run)), cacheFiles: cacheFilesOfRun(run), size,
        at: Number.isFinite(Date.parse(run.at)) ? Date.parse(run.at) : 0,
      });
      await pause();
    }
    runEntries.sort((a, b) => a.at - b.at || a.file.localeCompare(b.file));
    const blobFiles = await listBlobFiles(paths.blobs, pause);
    // Only what a run holds on to counts: copies without a run go away below, whatever happens to the runs.
    const blobBytes = new Map(blobFiles.map((blob) => [blob.name, blob.size]));
    const referenced = new Map();
    let totalBytes = 0;
    for (const entry of runEntries) {
      totalBytes += entry.size;
      for (const hash of entry.hashes) {
        if (!referenced.has(hash)) totalBytes += blobBytes.get(hash) ?? 0;
        referenced.set(hash, (referenced.get(hash) ?? 0) + 1);
      }
    }
    const removeOldestRun = () => {
      const entry = runEntries.shift();
      try {
        fs.rmSync(entry.file, { force: true });
      } catch {
        return; // leave it, and the copies it needs, for the next prune
      }
      summary.removedRuns += 1;
      totalBytes -= entry.size;
      for (const hash of entry.hashes) {
        const count = referenced.get(hash) - 1;
        if (count > 0) referenced.set(hash, count);
        else {
          referenced.delete(hash);
          totalBytes -= blobBytes.get(hash) ?? 0;
        }
      }
    };
    const maxBytes = Math.floor(settings.maxMegabytes * MB);
    if (!copiesOnly) await withMutex(paths.locks, () => {
      while (runEntries.length > settings.maxRuns) removeOldestRun();
      // The newest run stays even when it is too large alone: it is the one a user wants to undo.
      while (totalBytes > maxBytes && runEntries.length > 1) removeOldestRun();
    });
    const usedCache = new Set();
    for (const entry of runEntries) for (const name of entry.cacheFiles) usedCache.add(name);
    pruneCacheFiles(paths, usedCache);
    const cutoff = copiesOnly && !callsRunning && !hasRunningCalls(stateDir, now) ? started : now() - UNUSED_COPY_MS;
    for (const blob of blobFiles) {
      if (referenced.has(blob.name)) continue;
      try {
        // Looked at again here: a call that needs this copy has renewed its time, and may have saved its run by now.
        if (Math.floor(fs.statSync(blob.file).mtimeMs) > cutoff) {
          summary.keptCopies += 1;
          continue;
        }
        fs.rmSync(blob.file, { force: true });
        summary.removedBlobs += 1;
      } catch {
        // another prune may have removed it already
      }
      await pause();
    }
    return summary;
  }

  /** After a call: prune when the number of runs is well over the limit, else only now and then. */
  async function pruneIfDue() {
    const { maxRuns } = readHistorySettings(stateDir);
    let last = NaN;
    try {
      last = Number(fs.readFileSync(paths.pruned, "utf8"));
    } catch {
      // never pruned
    }
    const sinceMs = now() - last;
    if (sinceMs >= 0 && sinceMs < PRUNE_EVERY_MS && listRunFiles(paths.runs).length <= maxRuns + Math.floor(maxRuns / 10)) return undefined;
    // Saved first, so that calls that end at the same time do not all start.
    fs.writeFileSync(paths.pruned, String(now()));
    return prune();
  }

  return { saveRun, readRun, listRuns, removeRun, removeAll, prune, pruneIfDue, usage };
}
