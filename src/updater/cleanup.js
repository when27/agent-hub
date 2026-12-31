import fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { managerHome, realHome, root as defaultRoot } from "./platform.js";
import { Transaction } from "./transaction.js";

const RUNTIME_NAME = /^node-v(\d+\.\d+\.\d+)-(win|darwin|linux)-(x64|arm64)$/;
const RUNTIME_TEMP = /^(?:\.tmp-(?:[0-9a-f]{8}|\d+-\d{6})|tmp\.[a-zA-Z0-9]{6})$/;
const TRANSACTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODEL_BACKUP = /^(tokenizer\.json|tokenizer_config\.json|model_quantized\.onnx)\.([0-9a-f-]{36})\.bak$/;
const UPDATE_TEMP = /^update-([0-9a-f-]{36})\.json\.gz$/;
const ATOMIC_TEMP = /^(?:state\.json|pending|notifications|last-check)\.([0-9a-f-]{36})\.tmp$/;
// Folders that DSH and the hub's own tools make, with the random end that Node.js gives them. An end that a person could
// have typed, such as a word, a number or a word with a number, is left alone. So are about 3% of the random ones.
const HELPER_TEMP = /^(?:dsh-(?:subprocess-|spill-|acl-skill-)?|agent-hub-(?:git|client|build|build-native|fresh|smoke|benchmark-tasks)-)(?!(?:[A-Za-z]?[a-z]*|[A-Z]*)\d*$)[A-Za-z0-9]{6}$/;
const TEMP_MIN_AGE_MS = 3 * 24 * 60 * 60 * 1000;
// What the Harness Hub window's browser needs, <id> being the window. The next window removes them, if there is one.
const WINDOW_TEMP = /^(?:profile-([0-9a-f-]{36})|open-([0-9a-f-]{36})\.html)$/;
// Copies of a project for several workers, <project>-<hash>/<run>, as src/parts/store.js names them. That module is not
// imported, because the manager also starts from a copy of the hub that has only its own files.
const RUN_PROJECT = /^[a-z0-9-]{1,24}-[0-9a-f]{8}$/;
const RUN_NAME = /^\d{4}-[0-9a-f]{6}$/;
const RUN_MIN_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MODEL_DIR = ["local", "models", "minilm-751bff37"];
const KIND_ORDER = {
  runtime: 0,
  "runtime-staging": 1,
  "dependency-staging": 2,
  "model-backup": 3,
  "manager-temp": 4,
  "helper-temp": 5,
  "window-temp": 6,
  "part-run": 7,
};
const KIND_LABEL = {
  runtime: "Old private Node runtime",
  "runtime-staging": "Leftover runtime staging folder",
  "dependency-staging": "Orphaned dependency staging folder",
  "model-backup": "Orphaned model backup",
  "manager-temp": "Leftover update temporary file",
  "helper-temp": "Old temporary helper folder",
  "window-temp": "Leftover of a closed Harness Hub window",
  "part-run": "Old copies of a project",
};

function resolveNow(value) {
  let now;
  try {
    now = typeof value === "function" ? value() : value instanceof Date ? value.getTime() : value;
  } catch {
    now = NaN;
  }
  return typeof now === "number" && Number.isFinite(now) && Math.abs(now) <= 8.64e15
    ? now
    : Date.now();
}

/** The real path of a folder, or null when it is none. */
function realFolder(path) {
  let real;
  try {
    real = fs.realpathSync.native(path);
  } catch {
    return null;
  }
  try {
    return fs.lstatSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isLinkedPath(target, stat = lstatOrNull(target)) {
  if (!stat) return false;
  if (stat.isSymbolicLink()) return true;
  let real;
  try {
    real = fs.realpathSync.native(target);
  } catch {
    return true;
  }
  const normalize = (value) => {
    const full = resolve(value);
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  return normalize(real) !== normalize(target);
}

function isWithin(parent, target) {
  const rel = relative(parent, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function sameName(first, second) {
  return process.platform === "win32"
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

function isSafeDirectory(base, target) {
  if (!isWithin(base, target)) return false;
  let stat;
  try {
    stat = fs.lstatSync(base);
  } catch {
    return false;
  }
  if (isLinkedPath(base, stat) || !stat.isDirectory()) return false;
  let current = base;
  for (const part of relative(base, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    stat = lstatOrNull(current);
    if (!stat || isLinkedPath(current, stat) || !stat.isDirectory()) return false;
  }
  return true;
}

function readRegularText(file) {
  try {
    const stat = lstatOrNull(file);
    if (!stat || isLinkedPath(file, stat) || !stat.isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function inspectTree(target, boundary, kind) {
  if (!isWithin(boundary, target)) return null;
  const rel = relative(boundary, target);
  if (rel.includes(sep)) return null;
  const rootStat = lstatOrNull(target);
  if (!rootStat || isLinkedPath(target, rootStat)) return null;
  let bytes = 0;
  let newestMtimeMs = rootStat.mtimeMs;
  const identity = createHash("sha256");
  const visit = (path, stat) => {
    if (stat.mtimeMs > newestMtimeMs) newestMtimeMs = stat.mtimeMs;
    identity.update(JSON.stringify([path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]));
    if (stat.isSymbolicLink() && process.platform !== "win32") {
      // A browser that was killed leaves links that lead nowhere. Removing a folder removes its links, not their targets.
      if (kind === "window-temp") return true;
      // POSIX Node archives ship relative npm/npx links. Never traverse them.
      try {
        return isWithin(target, fs.realpathSync.native(path));
      } catch {
        return false;
      }
    }
    if (isLinkedPath(path, stat) || stat.dev !== rootStat.dev) return false;
    if (stat.isDirectory()) {
      let entries;
      try {
        entries = fs.readdirSync(path).sort();
      } catch {
        return false;
      }
      for (const name of entries) {
        const child = join(path, name);
        const childStat = lstatOrNull(child);
        if (!childStat || !visit(child, childStat)) return false;
      }
      return true;
    }
    if (stat.isFile()) {
      bytes += stat.size;
      return true;
    }
    return false;
  };
  if (!visit(target, rootStat)) return null;
  return { bytes, identity: identity.digest("hex"), newestMtimeMs };
}

function runtimeInstallerActive(runtimeRoot) {
  // Windows uses a file and the shell launcher uses a directory. Leave stale locks to the launcher.
  return !!lstatOrNull(join(runtimeRoot, ".install.lock")) ||
    !!lstatOrNull(join(runtimeRoot, "..", "install.lock"));
}

function protectedRuntimeNames(options, state) {
  const names = new Set();
  const addName = (name) => {
    if (typeof name === "string" && RUNTIME_NAME.test(name)) names.add(name);
  };
  const addPath = (value) => {
    if (typeof value !== "string" || !value.trim() || !/[\\/]/.test(value)) return;
    const full = resolve(value);
    for (const candidate of [full, (() => {
      try {
        return fs.realpathSync.native(full);
      } catch {
        return full;
      }
    })()]) {
      const rel = relative(state.runtimeRoot, candidate);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
      addName(rel.split(/[\\/]/)[0]);
    }
  };
  const addManifest = (file) => {
    const text = readRegularText(file);
    if (!text) return;
    try {
      const manifest = JSON.parse(text);
      for (const entry of Object.values(manifest?.archives ?? {})) {
        if (typeof entry?.file !== "string") continue;
        addName(entry.file.replace(/\.(?:tar\.gz|zip)$/, ""));
      }
    } catch {}
  };
  addPath(process.execPath);
  addPath(process.env.AGENT_HUB_NODE);
  for (const value of [
    options.nodeCommand,
    options.previous?.nodeCommand,
    options.state?.nodeCommand,
  ])
    addPath(value);
  const stateFile = options.stateFile ?? (options.dir ? join(options.dir, "state.json") : null);
  if (stateFile) {
    const text = readRegularText(stateFile);
    if (text) {
      try {
        addPath(JSON.parse(text).nodeCommand);
      } catch {}
    }
  }
  const manager = join(state.base, "manager");
  if (isSafeDirectory(state.home, manager)) {
    for (const folder of fs.readdirSync(manager)) {
      if (!/^[a-f0-9]{16}$/.test(folder)) continue;
      const saved = join(manager, folder, "state.json");
      if (!lstatOrNull(saved)) continue;
      const contents = readRegularText(saved);
      if (!contents) throw new Error("Cannot verify saved runtime references.");
      try {
        addPath(JSON.parse(contents).nodeCommand);
      } catch {
        throw new Error("Cannot verify saved runtime references.");
      }
    }
  }
  addManifest(join(state.root, "packaging", "node-runtime.json"));
  addManifest(join(state.base, "app", "packaging", "node-runtime.json"));
  if (isSafeDirectory(state.home, join(state.base, "bin"))) {
    const binDir = join(state.base, "bin");
    for (const name of ["agent-hub", "agent-hub.cmd"]) {
      const text = readRegularText(join(binDir, name));
      if (!text) continue;
      for (const match of text.matchAll(/node-v\d+(?:\.\d+)*(?:-[A-Za-z0-9._-]+)*/g))
        addName(match[0]);
    }
  }
  return names;
}

function protectedTransactionIds(state) {
  const result = { ids: new Set(), safe: true };
  let dirStat;
  try {
    dirStat = lstatOrNull(state.dir);
  } catch {
    result.safe = false;
    return result;
  }
  if (!dirStat) return { ...result, safe: false };
  if (!isSafeDirectory(state.base, state.dir)) {
    result.safe = false;
    return result;
  }
  for (const name of ["pending", "last"]) {
    const path = join(state.dir, name);
    const stat = lstatOrNull(path);
    if (!stat) {
      // A fresh manager home may point at a checkout whose rollback journal lives elsewhere.
      if (name === "last") result.safe = false;
      continue;
    }
    if (isLinkedPath(path, stat) || !stat.isFile()) {
      result.safe = false;
      continue;
    }
    try {
      const tx = new Transaction(state.dir).load(path);
      if (typeof tx.id === "string" && TRANSACTION_ID.test(tx.id)) result.ids.add(tx.id);
      else result.safe = false;
    } catch {
      result.safe = false;
    }
  }
  return result;
}

function managedState(options = {}) {
  const home = realHome(options.home);
  const base = join(home, ".agent-hub");
  const root = resolve(options.root ?? defaultRoot);
  const dir = options.dir ?? managerHome(home);
  const now = resolveNow(options.now);
  const helperTempRoot = realFolder(options.tempDir ?? tmpdir());
  const runtimeRoot = join(base, "runtime");
  const runtimeSafe = isSafeDirectory(home, runtimeRoot);
  const runtimeActive = runtimeSafe && runtimeInstallerActive(runtimeRoot);
  const stageRoot = join(root, ".agent-hub-stage");
  const stageSafe = isSafeDirectory(root, stageRoot);
  const modelDir = join(root, ...MODEL_DIR);
  const modelSafe = isSafeDirectory(root, modelDir);
  const managerSafe = isSafeDirectory(home, dir);
  const rollback = protectedTransactionIds({ base, dir });
  const stateBase = options.stateBase ? realFolder(options.stateBase) : null;
  const windowRoot = stateBase && join(stateBase, "run", "harness-hub");
  const partsRoot = join(base, "parts");
  const partsSafe = isSafeDirectory(home, partsRoot);
  const runtimeProtected = runtimeSafe ? protectedRuntimeNames(options, { home, base, root, runtimeRoot }) : new Set();
  return {
    home,
    base,
    root,
    dir,
    runtimeRoot,
    runtimeSafe,
    runtimeActive,
    runtimeProtected,
    stageRoot,
    stageSafe,
    modelDir,
    modelSafe,
    managerSafe,
    rollback,
    helperTempRoot,
    tempCutoff: now - TEMP_MIN_AGE_MS,
    windowRoot: windowRoot && isSafeDirectory(stateBase, windowRoot) ? windowRoot : null,
    partsRoot,
    partsSafe,
    runCutoff: now - RUN_MIN_AGE_MS,
  };
}

export function cleanupPlanId(candidates) {
  return createHash("sha256").update(JSON.stringify(candidates)).digest("hex");
}

function obsoleteRuntime(state, name, path) {
  const match = RUNTIME_NAME.exec(name);
  if (!match || [...state.runtimeProtected].some(value => sameName(value, name))) return false;
  // A name alone is not evidence that this folder belongs to the launcher.
  const executable = match[2] === "win" ? join(path, "node.exe") : join(path, "bin", "node");
  if (!lstatOrNull(executable)?.isFile() || !/^[a-f0-9]{64}$/i.test(readRegularText(join(path, ".complete"))?.trim() ?? ""))
    return false;
  const versions = [process.versions.node, ...Array.from(state.runtimeProtected, n => RUNTIME_NAME.exec(n)[1])];
  const parts = match[1].split(".").map(Number);
  return versions.some(version => {
    const diff = version.split(".").map((n, i) => Number(n) - parts[i]);
    return diff.find(n => n !== 0) > 0;
  });
}

function duplicateModelBackup(path, current) {
  const stat = lstatOrNull(current);
  if (!stat?.isFile() || isLinkedPath(current, stat) || stat.size !== fs.lstatSync(path).size) return false;
  return fs.readFileSync(path).equals(fs.readFileSync(current));
}

/** The folders that can hold old runs, one per project. */
function runFolders(state) {
  if (!state.partsSafe) return [];
  return fs.readdirSync(state.partsRoot).map((name) => join(state.partsRoot, name)).filter((path) => isRunFolder(state, path));
}

function isRunFolder(state, path) {
  return state.partsSafe && dirname(path) === state.partsRoot && RUN_PROJECT.test(relative(state.partsRoot, path))
    && isSafeDirectory(state.partsRoot, path);
}

/** Whether nothing below a folder of this kind changed for long enough. Other kinds have no age. */
function isOldEnough(state, kind, newestMtimeMs) {
  const cutoff = { "helper-temp": state.tempCutoff, "window-temp": state.tempCutoff, "part-run": state.runCutoff }[kind];
  return cutoff === undefined || newestMtimeMs < cutoff;
}

/** Whether the hub's note about its window names this one as open, or cannot be read. */
function windowMayBeOpen(state, id) {
  const path = join(state.windowRoot, "window.json");
  if (!lstatOrNull(path)) return false;
  try {
    const record = JSON.parse(readRegularText(path));
    return record.id === id && record.state !== "closed";
  } catch {
    return true;
  }
}

/** What a person has to know before old copies are deleted: from which project, and what in them never got there. */
function describeOldRun(path) {
  let run;
  try {
    run = JSON.parse(readRegularText(join(path, "state", "run.json")));
  } catch { /* described below */ }
  if (typeof run?.project !== "string" || typeof run.parts !== "object" || !run.parts) {
    return "Their notes are missing or damaged, so look into them first if you worked with several workers.";
  }
  const shown = (text) => String(text).replace(/\p{Cc}/gu, " ").slice(0, 400);
  const from = `From ${shown(run.project)}.`;
  const result = {
    landed: " The merged work is in that folder.",
    landing: " Bringing the merged work into that folder stopped halfway, so some of it may be missing there.",
  }[run.state];
  const missing = Object.entries(run.parts).filter(([, part]) => !result || part?.state !== "merged")
    .map(([name, part]) => `${name} (${part?.state})`);
  return from + (result ?? "") + (missing.length ? ` This work never got there: ${shown(missing.join(", "))}.` : "");
}

function classify(state, boundary, name, path, stat) {
  if (boundary === state.runtimeRoot && state.runtimeSafe && stat.isDirectory() && !state.runtimeActive) {
    if (RUNTIME_TEMP.test(name)) return "runtime-staging";
    if (obsoleteRuntime(state, name, path)) return "runtime";
  }
  if (boundary === state.dir && state.managerSafe && stat.isFile()) {
    const match = UPDATE_TEMP.exec(name) ?? ATOMIC_TEMP.exec(name);
    if (match && TRANSACTION_ID.test(match[1])) return "manager-temp";
  }
  if (state.helperTempRoot && boundary === state.helperTempRoot && stat.isDirectory() &&
      HELPER_TEMP.test(name) && isOldEnough(state, "helper-temp", stat.mtimeMs)) {
    return "helper-temp";
  }
  if (state.windowRoot && boundary === state.windowRoot) {
    const [, profileId, pageId] = WINDOW_TEMP.exec(name) ?? [];
    const id = stat.isDirectory() ? profileId : stat.isFile() ? pageId : undefined;
    if (id && TRANSACTION_ID.test(id) && !windowMayBeOpen(state, id)) return "window-temp";
  }
  if (stat.isDirectory() && RUN_NAME.test(name) && isRunFolder(state, boundary)) {
    // Looked at first, because walking through all the files of a run in use would take a while.
    const folder = join(path, "state");
    const notes = (isSafeDirectory(path, folder) && lstatOrNull(join(folder, "run.json"))) || stat;
    if (isOldEnough(state, "part-run", notes.mtimeMs)) return "part-run";
  }
  if (!state.rollback.safe) return;
  if (boundary === state.stageRoot && state.stageSafe && stat.isDirectory() && TRANSACTION_ID.test(name) &&
      !state.rollback.ids.has(name)) {
    const entries = fs.readdirSync(path);
    if (entries.every(entry => ["package.json", "package-lock.json", "previous", "node_modules", "replaced"].includes(entry)) &&
        entries.includes("package.json") && entries.includes("package-lock.json"))
      return "dependency-staging";
  }
  if (boundary === state.modelDir && state.modelSafe && stat.isFile()) {
    const match = MODEL_BACKUP.exec(name);
    if (match && TRANSACTION_ID.test(match[2]) && !state.rollback.ids.has(match[2]) &&
        duplicateModelBackup(path, join(boundary, match[1]))) return "model-backup";
  }
}

export function planCleanup(options = {}) {
  const state = managedState(options);
  const found = [];
  for (const boundary of [
    state.runtimeSafe && state.runtimeRoot, state.stageSafe && state.stageRoot,
    state.modelSafe && state.modelDir, state.managerSafe && state.dir, state.helperTempRoot, state.windowRoot,
    ...runFolders(state),
  ]) {
    if (!boundary) continue;
    for (const name of fs.readdirSync(boundary)) {
      const path = join(boundary, name);
      const stat = lstatOrNull(path);
      if (!stat || isLinkedPath(path, stat)) continue;
      const kind = classify(state, boundary, name, path, stat);
      if (!kind) continue;
      const inspected = inspectTree(path, boundary, kind);
      if (!inspected || !isOldEnough(state, kind, inspected.newestMtimeMs)) continue;
      found.push({ kind, path, ...inspected, ...(kind === "part-run" ? { note: describeOldRun(path) } : {}) });
    }
  }
  return found.sort((a, b) =>
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.trunc(bytes || 0))} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function cleanupMessage(item) {
  return `${KIND_LABEL[item.kind]}: ${item.path} (${formatBytes(item.bytes)})${item.note ? `. ${item.note}` : ""}`;
}

function boundaryFor(state, { kind, path }) {
  if (kind.startsWith("runtime")) return state.runtimeRoot;
  if (kind === "dependency-staging") return state.stageRoot;
  if (kind === "model-backup") return state.modelDir;
  if (kind === "helper-temp") return state.helperTempRoot;
  if (kind === "window-temp") return state.windowRoot;
  if (kind === "part-run") return dirname(path);
  return state.dir;
}

function removeIfEmpty(folder) {
  try { fs.rmdirSync(folder); } catch { /* it holds other runs */ }
}

export function applyCleanup(options = {}) {
  const candidates = planCleanup(options);
  if (options.confirmed !== true || options.dryRun || options.planId !== cleanupPlanId(candidates))
    return { changed: true, candidates, removed: [], failed: [] };
  const removed = [];
  const failed = [];
  for (const item of candidates) {
    const state = managedState(options);
    const boundary = boundaryFor(state, item);
    if (!boundary) {
      failed.push({ candidate: item, message: "No longer safe to remove." });
      continue;
    }
    const stat = lstatOrNull(item.path);
    if (!stat || isLinkedPath(item.path, stat) ||
        classify(state, boundary, relative(boundary, item.path), item.path, stat) !== item.kind) {
      failed.push({ candidate: item, message: "No longer safe to remove." });
      continue;
    }
    const inspected = inspectTree(item.path, boundary, item.kind);
    if (!inspected || inspected.identity !== item.identity || !isOldEnough(state, item.kind, inspected.newestMtimeMs)) {
      failed.push({ candidate: item, message: "Files changed after review. Preview again." });
      continue;
    }
    try {
      fs.rmSync(item.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(item);
      if (item.kind === "part-run") removeIfEmpty(boundary);
    } catch (error) {
      failed.push({
        candidate: item,
        message: error instanceof Error && error.message ? error.message : "Could not remove.",
      });
    }
  }
  return { candidates, removed, failed };
}
