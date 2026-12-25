import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HUB_ROOT } from "../config.js";
import { PRESET_IDS, PRESETS, getPreset, presetWorkerLimit } from "./presets.js";
import {
  IGNORES_CASE,
  DEFAULT_LOCK_TTL_MS,
  MAX_LOCK_TTL_MS,
  MIN_LOCK_TTL_MS,
  acquireFolderLock,
  atomicWriteJson,
  atomicWriteText,
  isDescendantPath,
  normalizeScopePath,
  pathsOverlap,
  readLocks,
  releaseFolderLock,
  withRunLock,
} from "./locks.js";
import { BILLBOARD_FILES, BILLBOARD_SLOTS } from "./billboard.js";

export const TEMPORARY_DIR = "temporary";
export const MAX_WORKERS = 6;
export const MAX_LISTED_RUNS = 25;
export const STAGES = Object.freeze([
  "plan",
  "implement",
  "compile",
  "billboard",
  "reconcile",
  "debloat",
  "verify_push",
  "ready_to_push",
  "escalated",
]);

const RUN_ID_PATTERN = /^run_(?:0[1-9]|[1-9]\d{1,3})$/;
const WORKER_ID_PATTERN = /^worker_0[1-6]$/;
const MAX_PROJECT_ROOTS = 20;
const DEFAULT_READ_LIMIT = 16 * 1024 * 1024;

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

function validateProjectRoot(projectRoot) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) {
    throw createError("INVALID_PROJECT_ROOT", "projectRoot must be a non-empty string.");
  }
}

function validateRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw createError("INVALID_RUN_ID", `Invalid runId "${String(runId)}"; expected run_01 through run_9999.`);
  }
}

function validateWorkerId(workerId) {
  if (typeof workerId !== "string" || !WORKER_ID_PATTERN.test(workerId)) {
    throw createError("INVALID_WORKER_ID", `Invalid workerId "${String(workerId)}"; expected worker_01 through worker_06.`);
  }
}

function workerIdForIndex(index) {
  return `worker_${String(index + 1).padStart(2, "0")}`;
}

function isWithinRoot(rootPath, candidatePath) {
  const relative = path.relative(rootPath, candidatePath);
  if (path.isAbsolute(relative)) return false;
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function canonicalPath(value) {
  const rest = [];
  let current = path.resolve(value);
  let found;
  for (;;) {
    try {
      found = path.join(fs.realpathSync.native(current), ...rest);
      break;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        found = path.resolve(value);
        break;
      }
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
  if (found.startsWith("\\\\?\\UNC\\")) return `\\\\${found.slice(8)}`;
  if (found.startsWith("\\\\?\\")) return found.slice(4);
  return found;
}

// On Windows some junctions are reported as directories by lstatSync(); the directory entry
// still reports them as symbolic links, so check both before trusting a path component.
function isDirentSymlink(filePath) {
  if (process.platform !== "win32") return false;
  try {
    const resolved = path.resolve(filePath);
    const base = path.basename(resolved).toLowerCase();
    const entries = fs.readdirSync(path.dirname(resolved), { withFileTypes: true });
    return entries.some(entry => entry.name.toLowerCase() === base && entry.isSymbolicLink());
  } catch {
    return false;
  }
}

/**
 * Verify that targetPath is lexically and canonically inside rootDir and that no intermediate
 * component (including the target) is a symlink or NTFS junction.
 */
export function assertContained(rootDir, targetPath) {
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    throw createError("INVALID_PROJECT_ROOT", "rootDir must be a non-empty string.");
  }
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    throw createError("PATH_OUTSIDE_ROOT", "targetPath must be a non-empty string.");
  }
  const rootResolved = path.resolve(rootDir);
  const targetResolved = path.resolve(targetPath);
  if (!isWithinRoot(rootResolved, targetResolved)) {
    throw createError("PATH_OUTSIDE_ROOT", `Path "${targetPath}" escapes root "${rootDir}".`);
  }
  const relative = path.relative(rootResolved, targetResolved);
  const segments = relative ? relative.split(path.sep).filter(Boolean) : [];
  let current = rootResolved;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") break;
      throw error;
    }
    if (stat.isSymbolicLink() || isDirentSymlink(current)) {
      throw createError("SYMLINK_REJECTED", `Refusing symlink or junction inside workspace: ${current}`);
    }
  }
  const rootCanonical = canonicalPath(rootResolved);
  const targetCanonical = canonicalPath(targetResolved);
  if (!isWithinRoot(rootCanonical, targetCanonical)) {
    throw createError("PATH_OUTSIDE_ROOT", `Path "${targetPath}" resolves outside root "${rootDir}".`);
  }
  return targetResolved;
}

/** Read a bounded regular file, refusing symlinks, junctions, directories and oversized files. */
export function readBoundedFile(filePath, maxBytes = DEFAULT_READ_LIMIT) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw createError("INVALID_PATH", "filePath must be a non-empty string.");
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw createError("INVALID_LIMIT", "maxBytes must be a positive number.");
  }
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || isDirentSymlink(filePath)) {
    throw createError("SYMLINK_REJECTED", `Refusing symlink or junction: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw createError("INVALID_FILE", `Not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw createError(
      "FILE_TOO_LARGE",
      `File is ${stat.size} bytes, above the limit of ${maxBytes}: ${filePath}`,
      { size: stat.size, maxBytes },
    );
  }
  return fs.readFileSync(filePath, "utf8");
}

function runJsonPath(runDir) {
  return path.join(runDir, "run.json");
}

function readRunJson(runDir) {
  const file = runJsonPath(runDir);
  assertContained(runDir, file);
  let raw;
  try {
    raw = readBoundedFile(file);
  } catch (error) {
    if (error.code === "ENOENT") throw createError("RUN_NOT_FOUND", `No run.json found in ${runDir}.`);
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw createError("INVALID_RUN", "run.json is not valid JSON.");
  }
}

function writeRunJson(runDir, run) {
  const file = runJsonPath(runDir);
  assertContained(runDir, file);
  atomicWriteJson(file, run);
}

export function resolveRunDir(projectRoot, runId) {
  validateProjectRoot(projectRoot);
  validateRunId(runId);
  const projectResolved = path.resolve(projectRoot);
  const tempRoot = path.resolve(projectResolved, TEMPORARY_DIR);
  const runDir = path.resolve(tempRoot, runId);
  const relative = path.relative(tempRoot, runDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw createError("INVALID_RUN_ID", "runId must resolve inside the project temporary directory.");
  }
  assertContained(projectResolved, runDir);
  return runDir;
}

/** The project root of a run folder in the layout <project>/temporary/run_XX, or null for any other shape. */
export function projectRootForRunDir(runDir) {
  if (typeof runDir !== "string" || !runDir.trim()) return null;
  const resolved = path.resolve(runDir);
  const runId = path.basename(resolved);
  if (!RUN_ID_PATTERN.test(runId)) return null;
  const temporary = path.dirname(resolved);
  const folded = (text) => IGNORES_CASE ? text.toLowerCase() : text;
  if (folded(path.basename(temporary)) !== TEMPORARY_DIR) return null;
  const projectRoot = path.dirname(temporary);
  try {
    if (folded(path.resolve(resolveRunDir(projectRoot, runId))) !== folded(resolved)) return null;
  } catch {
    return null;
  }
  return projectRoot;
}

function createPendingSlot() {
  return {
    status: "pending",
    model: "",
    submittedAt: null,
  };
}

function createPendingSlots() {
  return Object.fromEntries(BILLBOARD_SLOTS.map(slot => [slot, createPendingSlot()]));
}

function normalizeAssignments(preset, assignments) {
  const capacity = Math.min(presetWorkerLimit(preset) || MAX_WORKERS, MAX_WORKERS);
  if (!Array.isArray(assignments)) {
    throw createError("INVALID_ASSIGNMENTS", "assignments must be an array.");
  }
  if (assignments.length > capacity) {
    throw createError(
      "WORKER_LIMIT",
      `Preset "${preset.id}" allows at most ${capacity} worker assignments.`,
    );
  }
  const seenWorkers = new Set();
  const normalized = assignments.map((assignment, index) => {
    if (!assignment || typeof assignment !== "object" || Array.isArray(assignment)) {
      throw createError("INVALID_ASSIGNMENTS", `Assignment ${index + 1} must be an object.`);
    }
    const workerId = assignment.workerId === undefined ? workerIdForIndex(index) : assignment.workerId;
    validateWorkerId(workerId);
    const workerNumber = Number(workerId.slice(-2));
    if (workerNumber > capacity) {
      throw createError(
        "WORKER_LIMIT",
        `Preset "${preset.id}" only has ${capacity} workers; ${workerId} is out of range.`,
      );
    }
    if (seenWorkers.has(workerId)) {
      throw createError("DUPLICATE_WORKER", `Worker "${workerId}" is assigned more than once.`);
    }
    seenWorkers.add(workerId);
    const rawPaths = assignment.paths !== undefined
      ? assignment.paths
      : (assignment.path !== undefined ? [assignment.path] : undefined);
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw createError("INVALID_PATHS", `Assignment for ${workerId} must contain a non-empty paths array.`);
    }
    const normalizedPaths = [...new Set(rawPaths.map(normalizeScopePath))];
    const owner = typeof assignment.owner === "string" ? assignment.owner : "";
    if (assignment.task !== undefined && typeof assignment.task !== "string") {
      throw createError("INVALID_ASSIGNMENTS", `Assignment for ${workerId} task must be a string.`);
    }
    const task = typeof assignment.task === "string" ? assignment.task.trim() : "";
    return { workerId, paths: normalizedPaths, owner, task };
  });

  for (let leftIndex = 0; leftIndex < normalized.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < normalized.length; rightIndex += 1) {
      const left = normalized[leftIndex];
      const right = normalized[rightIndex];
      for (const leftPath of left.paths) {
        for (const rightPath of right.paths) {
          if (pathsOverlap(leftPath, rightPath)) {
            throw createError(
              "PATH_OVERLAP",
              `Assignments for ${left.workerId} (${leftPath}) and ${right.workerId} (${rightPath}) overlap.`,
              { workers: [left.workerId, right.workerId], paths: [leftPath, rightPath] },
            );
          }
        }
      }
    }
  }
  return normalized;
}

function sanitizeWorkers(workers) {
  const result = {};
  if (!workers || typeof workers !== "object" || Array.isArray(workers)) return result;
  for (const [workerId, worker] of Object.entries(workers)) {
    if (!worker || typeof worker !== "object" || Array.isArray(worker)) continue;
    result[workerId] = {
      workerId,
      status: typeof worker.status === "string" ? worker.status : "pending",
      owner: typeof worker.owner === "string" ? worker.owner : "",
      task: typeof worker.task === "string" ? worker.task : "",
      paths: Array.isArray(worker.paths) ? [...worker.paths] : [],
      reportPath: worker.reportPath ?? null,
      reportedAt: worker.reportedAt ?? null,
      filesTouched: Array.isArray(worker.filesTouched) ? [...worker.filesTouched] : [],
      outOfScopeFiles: Array.isArray(worker.outOfScopeFiles) ? [...worker.outOfScopeFiles] : [],
    };
  }
  return result;
}

function sanitizeBillboard(billboard, patchCycle) {
  const unlocked = billboard?.unlocked === true;
  const sourceSlots = billboard?.slots && typeof billboard.slots === "object" && !Array.isArray(billboard.slots)
    ? billboard.slots
    : {};
  const slots = {};
  let completedCount = 0;
  for (const slot of BILLBOARD_SLOTS) {
    const entry = sourceSlots[slot] && typeof sourceSlots[slot] === "object" ? sourceSlots[slot] : {};
    const status = typeof entry.status === "string" ? entry.status : "pending";
    if (status === "locked") completedCount += 1;
    const model = typeof entry.model === "string" ? entry.model : "";
    const submittedAt = entry.submittedAt ?? null;
    if (!unlocked) {
      // Blind phase: never expose file names, finding counts or blocker counts for locked slots.
      slots[slot] = { status, model, submittedAt };
    } else {
      slots[slot] = {
        status,
        file: status === "locked" ? `billboard/${BILLBOARD_FILES[slot]}` : null,
        model,
        submittedAt,
        findingCount: Number.isFinite(entry.findingCount) ? entry.findingCount : 0,
        blockingCount: Number.isFinite(entry.blockingCount) ? entry.blockingCount : 0,
      };
    }
  }
  return {
    cycle: Number.isFinite(billboard?.cycle)
      ? billboard.cycle
      : (Number.isFinite(patchCycle) ? patchCycle : 0),
    unlocked,
    unlockedAt: billboard?.unlockedAt ?? null,
    completedCount,
    totalSlots: BILLBOARD_SLOTS.length,
    slots,
  };
}

function sanitizeVerdict(verdict) {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return null;
  return {
    summary: typeof verdict.summary === "string" ? verdict.summary : "",
    approvePush: verdict.approvePush === true,
    acceptedBlockers: Number.isFinite(verdict.acceptedBlockers) ? verdict.acceptedBlockers : 0,
    counts: verdict.counts && typeof verdict.counts === "object" && !Array.isArray(verdict.counts)
      ? { ...verdict.counts }
      : { accept: 0, reject: 0, defer: 0 },
    autoDroppedNits: Number.isFinite(verdict.autoDroppedNits) ? verdict.autoDroppedNits : 0,
    submittedAt: verdict.submittedAt ?? null,
  };
}

function sanitizeDebloat(debloat) {
  if (!debloat || typeof debloat !== "object" || Array.isArray(debloat)) return null;
  if (debloat.status !== "done") return { status: "pending" };
  return {
    status: "done",
    summary: typeof debloat.summary === "string" ? debloat.summary : "",
    filesTouched: Array.isArray(debloat.filesTouched) ? [...debloat.filesTouched] : [],
    reportPath: debloat.reportPath ?? null,
    submittedAt: debloat.submittedAt ?? null,
  };
}

export function initRun(
  projectRoot,
  { runId, preset, taskSpec, assignments = [], lockTtlMs, now = Date.now } = {},
) {
  validateProjectRoot(projectRoot);
  if (typeof preset !== "string" || !PRESET_IDS.includes(preset)) {
    throw createError("INVALID_PRESET", `preset must be explicitly one of: ${PRESET_IDS.join(", ")}.`);
  }
  const presetDef = PRESETS[preset];
  if (typeof taskSpec !== "string" || !taskSpec.trim()) {
    throw createError("INVALID_TASK_SPEC", "taskSpec must be a non-empty string.");
  }
  if (lockTtlMs !== undefined &&
      (!Number.isFinite(lockTtlMs) || lockTtlMs < MIN_LOCK_TTL_MS || lockTtlMs > MAX_LOCK_TTL_MS)) {
    throw createError("INVALID_TTL", `ttlMs must be between ${MIN_LOCK_TTL_MS} and ${MAX_LOCK_TTL_MS}.`);
  }
  const normalizedAssignments = normalizeAssignments(presetDef, assignments);
  const capacity = Math.min(presetWorkerLimit(presetDef) || MAX_WORKERS, MAX_WORKERS);
  const explicitRunId = runId !== undefined && runId !== null;
  if (explicitRunId) resolveRunDir(projectRoot, runId);

  const at = currentTime(now);
  const tempRoot = path.resolve(projectRoot, TEMPORARY_DIR);
  fs.mkdirSync(tempRoot, { recursive: true });

  let chosenRunId;
  let runDir;
  if (explicitRunId) {
    chosenRunId = runId;
    runDir = resolveRunDir(projectRoot, chosenRunId);
    try {
      fs.mkdirSync(runDir);
    } catch (error) {
      if (error.code === "EEXIST") throw createError("RUN_EXISTS", `Run directory ${chosenRunId} already exists.`);
      throw error;
    }
  } else {
    let created = false;
    for (let index = 1; index <= 9999; index += 1) {
      const candidate = `run_${String(index).padStart(2, "0")}`;
      const candidateDir = resolveRunDir(projectRoot, candidate);
      try {
        fs.mkdirSync(candidateDir);
        chosenRunId = candidate;
        runDir = candidateDir;
        created = true;
        break;
      } catch (error) {
        if (error.code === "EEXIST") continue;
        throw error;
      }
    }
    if (!created) throw createError("RUN_LIMIT", "No free run_XXXX id is available.");
  }

  let completed = false;
  try {
    const status = withRunLock(runDir, () => {
      const workerIds = Array.from({ length: capacity }, (_, index) => workerIdForIndex(index));
      for (const workerId of workerIds) {
        fs.mkdirSync(path.join(runDir, workerId, "scratch"), { recursive: true });
      }
      fs.mkdirSync(path.join(runDir, "billboard"), { recursive: true });
      const taskSpecPath = path.join(runDir, "task_spec.md");
      assertContained(runDir, taskSpecPath);
      atomicWriteText(taskSpecPath, taskSpec);

      let lockedAssignments = 0;
      for (const assignment of normalizedAssignments) {
        acquireFolderLock(runDir, {
          workerId: assignment.workerId,
          paths: assignment.paths,
          owner: assignment.owner,
          ttlMs: lockTtlMs === undefined ? DEFAULT_LOCK_TTL_MS : lockTtlMs,
          now: () => at,
          allowUninitialized: true,
        });
        lockedAssignments += 1;
      }
      if (!lockedAssignments) {
        const locksPath = path.join(runDir, "locks.json");
        assertContained(runDir, locksPath);
        atomicWriteJson(locksPath, { version: 1, locks: [] });
      }

      const assignmentByWorker = new Map(normalizedAssignments.map(assignment => [assignment.workerId, assignment]));
      const workers = {};
      for (const workerId of workerIds) {
        const assignment = assignmentByWorker.get(workerId);
        workers[workerId] = {
          workerId,
          status: assignment ? "pending" : "unassigned",
          owner: assignment?.owner ?? "",
          task: assignment?.task ?? "",
          paths: assignment ? [...assignment.paths] : [],
          reportPath: null,
          reportedAt: null,
          filesTouched: [],
          outOfScopeFiles: [],
        };
      }

      const run = {
        version: 1,
        runId: chosenRunId,
        preset: presetDef.id,
        workerLimit: capacity,
        stage: "implement",
        status: "active",
        createdAt: at,
        updatedAt: at,
        patchCycle: 0,
        maxPatchCycles: presetDef.maxPatchCycles,
        assignments: normalizedAssignments.map(assignment => ({
          workerId: assignment.workerId,
          paths: [...assignment.paths],
          owner: assignment.owner,
          task: assignment.task,
        })),
        workers,
        compiled: null,
        billboard: {
          cycle: 0,
          unlocked: false,
          unlockedAt: null,
          slots: createPendingSlots(),
        },
        verdict: null,
        ...(presetDef.id === "high" && { debloat: { status: "pending" } }),
      };
      writeRunJson(runDir, run);
      return getRunStatus(projectRoot, chosenRunId, { now: () => at });
    });
    completed = true;
    return status;
  } finally {
    if (!completed) {
      try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
    }
  }
}

function formatListItem(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") return JSON.stringify(item);
  return String(item);
}

function formatListSection(items) {
  const list = Array.isArray(items) ? items : (items == null ? [] : [items]);
  if (!list.length) return ["None."];
  return list.map(item => `- ${formatListItem(item)}`);
}

function formatCommands(commands) {
  const list = Array.isArray(commands) ? commands : (commands == null ? [] : [commands]);
  if (!list.length) return ["None."];
  return list.map(item => {
    if (typeof item === "string") return `- ${item}`;
    if (item && typeof item === "object") {
      const command = item.command ?? item.cmd ?? item.name ?? "";
      const exitCode = item.exitCode ?? item.code ?? item.exit ?? item.status ?? "";
      if (command !== "" && exitCode !== "") return `- ${command} (exit code: ${exitCode})`;
      if (command !== "") return `- ${command}`;
      return `- ${JSON.stringify(item)}`;
    }
    return `- ${String(item)}`;
  });
}

export function submitWorkerReport(
  projectRoot,
  runId,
  {
    workerId,
    filesTouched = [],
    requirementsMet = [],
    requirementsSkipped = [],
    commands = [],
    assumptions = [],
    notes = "",
    releaseLock = true,
    now = Date.now,
  } = {},
) {
  const runDir = resolveRunDir(projectRoot, runId);
  validateWorkerId(workerId);
  if (!Array.isArray(filesTouched)) {
    throw createError("INVALID_FILES", "filesTouched must be an array.");
  }
  return withRunLock(runDir, () => {
    const run = readRunJson(runDir);
    const workerState = run.workers ? run.workers[workerId] : undefined;
    if (!workerState || typeof workerState !== "object" || Array.isArray(workerState)) {
      throw createError("UNKNOWN_WORKER", `Worker "${workerId}" is not part of run ${runId}.`);
    }
    const at = currentTime(now);
    const assignedPaths = Array.isArray(workerState.paths) ? workerState.paths : [];
    const activeLocks = readLocks(runDir, { now: () => at }).active;
    if (!workerIsParticipating(workerId, workerState, workerParticipationSets(run, activeLocks))) {
      throw createError(
        "WORKER_UNASSIGNED",
        `Worker "${workerId}" is unassigned in run ${runId}; acquire a folder lock or assign work before submitting a report.`,
      );
    }
    const normalizedFiles = [...new Set(filesTouched.map(normalizeScopePath))];
    const outOfScopeFiles = normalizedFiles.filter(file => {
      if (!assignedPaths.length) return true;
      return !assignedPaths.some(assigned => isDescendantPath(assigned, file));
    });

    const lines = [
      `# Worker Report: ${workerId}`,
      "",
      "## Files Touched",
      ...formatListSection(normalizedFiles),
      "",
      "## Requirements Met",
      ...formatListSection(requirementsMet),
      "",
      "## Requirements Skipped",
      ...formatListSection(requirementsSkipped),
      "",
      "## Commands & Exit Codes",
      ...formatCommands(commands),
      "",
      "## Known Assumptions",
      ...formatListSection(assumptions),
      "",
      "## Notes",
      String(notes ?? "").trim() || "None.",
      "",
    ];
    const reportPath = `${workerId}/report.md`;
    const reportFile = path.join(runDir, workerId, "report.md");
    assertContained(runDir, reportFile);
    atomicWriteText(reportFile, lines.join("\n"));

    let lockReleased = false;
    if (releaseLock !== false) {
      const releaseResult = releaseFolderLock(runDir, { workerId, now: () => at });
      lockReleased = releaseResult.released;
    }
    run.workers[workerId] = {
      ...workerState,
      workerId,
      status: "reported",
      reportPath,
      reportedAt: at,
      filesTouched: normalizedFiles,
      outOfScopeFiles,
    };
    run.updatedAt = at;
    writeRunJson(runDir, run);
    return { workerId, reportPath, lockReleased, outOfScopeFiles };
  });
}

/**
 * Record the Debloater's result, the last step of a High run after the approving verdict. It clears the run
 * for the push. Changed files need checks that passed, because nobody reviewed them after the billboard.
 */
export function submitDebloatReport(
  projectRoot,
  runId,
  { summary = "", filesTouched = [], commands = [], now = Date.now } = {},
) {
  const runDir = resolveRunDir(projectRoot, runId);
  const summaryText = String(summary ?? "").trim();
  if (!summaryText) {
    throw createError("SUMMARY_REQUIRED", "Say what the debloater removed or simplified, or that nothing needed it.");
  }
  if (!Array.isArray(filesTouched)) throw createError("INVALID_FILES", "filesTouched must be an array.");
  if (!Array.isArray(commands)) throw createError("INVALID_COMMANDS", "commands must be an array.");
  const files = [...new Set(filesTouched.map(normalizeScopePath))];
  const hasPassed = check => typeof check?.command === "string" && check.command.trim() !== "" && check.exitCode === 0;
  if (files.length && (!commands.length || !commands.every(hasPassed))) {
    throw createError(
      "DEBLOAT_UNVERIFIED",
      "The debloat step changed files, so pass the checks that ran afterwards in commands; each needs its command and exitCode 0.",
    );
  }
  return withRunLock(runDir, () => {
    const run = readRunJson(runDir);
    if (run.stage !== "debloat") {
      throw createError(
        "DEBLOAT_NOT_DUE",
        `Run ${runId} is at stage "${run.stage}". The debloat step follows a verdict with approve_push.`,
      );
    }
    const at = currentTime(now);
    const reportPath = "debloat.md";
    const reportFile = path.join(runDir, reportPath);
    assertContained(runDir, reportFile);
    atomicWriteText(reportFile, [
      "# Debloat Report",
      "",
      summaryText,
      "",
      "## Files Touched",
      ...formatListSection(files),
      "",
      "## Commands & Exit Codes",
      ...formatCommands(commands),
      "",
    ].join("\n"));
    run.debloat = { status: "done", summary: summaryText, filesTouched: files, reportPath, submittedAt: at };
    run.stage = "ready_to_push";
    run.status = "completed";
    run.updatedAt = at;
    writeRunJson(runDir, run);
    return { runId, stage: run.stage, status: run.status, debloat: sanitizeDebloat(run.debloat) };
  });
}

function formatDiscrepancy(item) {
  if (typeof item === "string") return `- ${item}`;
  if (item && typeof item === "object") {
    const label = item.message ?? item.description ?? item.issue ?? item.claim ?? JSON.stringify(item);
    const worker = item.workerId ?? item.worker;
    return worker ? `- [${worker}] ${label}` : `- ${label}`;
  }
  return `- ${String(item)}`;
}

function assertCompileAllowed(run) {
  if (run.status === "escalated") {
    throw createError("PATCH_CAP_REACHED", "Run is escalated; compile is refused.");
  }
  if (run.status === "completed") {
    throw createError("RUN_COMPLETED", "Run is already completed; compile is refused.");
  }
}

function clearBillboardArtifacts(runDir) {
  const billboardDir = path.join(runDir, "billboard");
  for (const fileName of [...Object.values(BILLBOARD_FILES), "final_verdict.md"]) {
    const file = path.join(billboardDir, fileName);
    assertContained(runDir, file);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw createError("SYMLINK_REJECTED", `Refusing symlink billboard file: ${file}`);
    if (stat.isFile()) fs.rmSync(file, { force: true });
  }
}

export async function compileRun(
  projectRoot,
  runId,
  {
    compiledBrief,
    diffText,
    testOutput = "",
    discrepancies = [],
    baseRef = "HEAD",
    generateDiff,
    now = Date.now,
  } = {},
) {
  const runDir = resolveRunDir(projectRoot, runId);
  assertCompileAllowed(readRunJson(runDir));
  if (typeof compiledBrief !== "string" || !compiledBrief.trim()) {
    throw createError("BRIEF_REQUIRED", "compiledBrief must be a non-empty string.");
  }

  let diff;
  if (typeof diffText === "string") {
    diff = diffText;
  } else if (typeof generateDiff === "function") {
    diff = await generateDiff({ projectRoot, runId, baseRef });
  } else {
    const { openRepository } = await import("../safe-git.js");
    const repo = await openRepository(projectRoot);
    try {
      if (typeof repo?.unifiedDiff !== "function") {
        throw createError("DIFF_GENERATOR_UNAVAILABLE", "Repository helper does not provide unifiedDiff().");
      }
      diff = await repo.unifiedDiff(baseRef, { exclude: ["temporary"] });
    } finally {
      repo?.close?.();
    }
  }
  if (typeof diff !== "string" || !diff.trim()) {
    throw createError("DIFF_REQUIRED", "combined.diff is missing or empty; refusing to compile without a raw diff.");
  }

  const discrepancyList = Array.isArray(discrepancies) ? discrepancies : (discrepancies == null ? [] : [discrepancies]);
  const testText = typeof testOutput === "string" ? testOutput : String(testOutput ?? "");
  const sections = [compiledBrief.trimEnd()];
  if (discrepancyList.length) {
    sections.push("", "## Discrepancies", ...discrepancyList.map(formatDiscrepancy));
  }
  if (testText.trim()) {
    sections.push("", "## Test Output", "```text", testText.replace(/\r?\n$/, ""), "```");
  }
  const briefContent = `${sections.join("\n")}\n`;
  const diffSha256 = createHash("sha256").update(diff, "utf8").digest("hex");
  const at = currentTime(now);

  return withRunLock(runDir, () => {
    const run = readRunJson(runDir);
    assertCompileAllowed(run);
    const patchCycle = Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
    const board = run.billboard && typeof run.billboard === "object" && !Array.isArray(run.billboard)
      ? run.billboard
      : null;
    const boardSlots = board?.slots && typeof board.slots === "object" && !Array.isArray(board.slots)
      ? board.slots
      : {};
    const hasSubmissions = Boolean(
      board && (board.unlocked === true || BILLBOARD_SLOTS.some(slot => boardSlots[slot]?.status === "locked")),
    );
    const staleCycle = Boolean(board && Number.isFinite(board.cycle) && board.cycle !== patchCycle);
    if (!board || hasSubmissions || staleCycle) {
      if (hasSubmissions || staleCycle) clearBillboardArtifacts(runDir);
      run.billboard = {
        cycle: patchCycle,
        unlocked: false,
        unlockedAt: null,
        slots: createPendingSlots(),
      };
      if (hasSubmissions) run.verdict = null;
    }

    const combinedPath = path.join(runDir, "combined.diff");
    const briefPath = path.join(runDir, "compiled_brief.md");
    assertContained(runDir, combinedPath);
    assertContained(runDir, briefPath);
    atomicWriteText(combinedPath, diff);
    atomicWriteText(briefPath, briefContent);

    const compiled = {
      at,
      cycle: patchCycle,
      baseRef,
      diffBytes: Buffer.byteLength(diff, "utf8"),
      diffSha256,
      discrepancyCount: discrepancyList.length,
      hasTestOutput: testText.trim().length > 0,
    };
    run.stage = "billboard";
    run.compiled = compiled;
    run.updatedAt = at;
    writeRunJson(runDir, run);
    return { ...compiled, runId, stage: run.stage, status: run.status };
  });
}

function resolveRunWorkerLimit(run, workers) {
  const preset = getPreset(run?.preset);
  const candidates = [run?.workerLimit, preset ? presetWorkerLimit(preset) : 0];
  for (const candidate of candidates) {
    if (Number.isInteger(candidate) && candidate > 0) return Math.min(candidate, MAX_WORKERS);
  }
  const existing = Object.keys(workers).filter(workerId => WORKER_ID_PATTERN.test(workerId)).length;
  return Math.min(existing, MAX_WORKERS);
}

function workerParticipationSets(run, activeLocks) {
  const assignmentIds = new Set();
  for (const assignment of Array.isArray(run.assignments) ? run.assignments : []) {
    if (assignment && typeof assignment === "object" && typeof assignment.workerId === "string"
        && Array.isArray(assignment.paths) && assignment.paths.length > 0) {
      assignmentIds.add(assignment.workerId);
    }
  }
  const activeLockIds = new Set(
    (Array.isArray(activeLocks) ? activeLocks : [])
      .map(lock => lock?.workerId)
      .filter(workerId => typeof workerId === "string"),
  );
  return { assignmentIds, activeLockIds };
}

function workerIsParticipating(workerId, worker, { assignmentIds, activeLockIds }) {
  const paths = Array.isArray(worker?.paths) ? worker.paths : [];
  const reported = worker?.status === "reported" || Boolean(worker?.reportPath)
    || worker?.reportedAt != null
    || (Array.isArray(worker?.filesTouched) && worker.filesTouched.length > 0);
  return assignmentIds.has(workerId) || paths.length > 0 || activeLockIds.has(workerId) || reported
    || Boolean(worker && worker.status !== "unassigned" && (worker.task || worker.owner));
}

function computeWorkerParticipation(run, workers, activeLocks, workerLimit) {
  const participation = workerParticipationSets(run, activeLocks);
  const slotIds = new Set();
  for (let index = 0; index < workerLimit; index += 1) slotIds.add(workerIdForIndex(index));
  for (const workerId of Object.keys(workers)) {
    if (WORKER_ID_PATTERN.test(workerId)) slotIds.add(workerId);
  }
  const activeWorkerIds = [];
  const unassignedWorkerIds = [];
  for (const workerId of [...slotIds].sort()) {
    const worker = workers[workerId];
    if (workerIsParticipating(workerId, worker, participation)) activeWorkerIds.push(workerId);
    else unassignedWorkerIds.push(workerId);
  }
  return { activeWorkerIds, activeWorkerCount: activeWorkerIds.length, unassignedWorkerIds };
}

export function getRunStatus(projectRoot, runId, { now = Date.now } = {}) {
  const runDir = resolveRunDir(projectRoot, runId);
  const run = readRunJson(runDir);
  const at = currentTime(now);
  const locks = readLocks(runDir, { now: () => at });
  const patchCycle = Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
  const workers = sanitizeWorkers(run.workers);
  const workerLimit = resolveRunWorkerLimit(run, workers);
  const participation = computeWorkerParticipation(run, workers, locks.active, workerLimit);
  return {
    runId: run.runId ?? runId,
    preset: run.preset ?? null,
    stage: run.stage ?? "implement",
    status: run.status ?? "active",
    patchCycle,
    maxPatchCycles: Number.isFinite(run.maxPatchCycles)
      ? run.maxPatchCycles
      : (getPreset(run.preset)?.maxPatchCycles ?? 0),
    workerLimit,
    workers,
    activeWorkerIds: participation.activeWorkerIds,
    activeWorkerCount: participation.activeWorkerCount,
    unassignedWorkerIds: participation.unassignedWorkerIds,
    locks: { active: locks.active, expired: locks.expired },
    compiled: run.compiled ?? null,
    billboard: sanitizeBillboard(run.billboard, patchCycle),
    verdict: sanitizeVerdict(run.verdict),
    debloat: sanitizeDebloat(run.debloat),
    createdAt: run.createdAt ?? null,
    updatedAt: run.updatedAt ?? null,
    escalatedAt: run.escalatedAt ?? null,
    escalationReason: run.escalationReason ?? null,
    remainingBlockers: Array.isArray(run.remainingBlockers) ? [...run.remainingBlockers] : [],
  };
}

function stateDirOrDefault(stateDir) {
  return stateDir || process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
}

function rootsStateDir(stateDir) {
  return path.join(stateDirOrDefault(stateDir), "run");
}

function parseRootList(parsed) {
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.roots) ? parsed.roots : []);
  return list
    .filter(root => typeof root === "string" && root.trim())
    .map(root => path.resolve(root));
}

export function readProjectRoots(stateDir) {
  const runStateDir = rootsStateDir(stateDir);
  const file = path.join(runStateDir, "pipeline-roots.json");
  try {
    assertContained(runStateDir, file);
    return parseRootList(JSON.parse(readBoundedFile(file)));
  } catch {
    return [];
  }
}

/** Remember an external project root so Harness Hub /pipeline can discover its runs. */
export function registerProjectRoot(stateDir, projectRoot) {
  validateProjectRoot(projectRoot);
  const runStateDir = rootsStateDir(stateDir);
  fs.mkdirSync(runStateDir, { recursive: true });
  const resolvedRoot = path.resolve(projectRoot);
  const keyOf = root => (process.platform === "win32" ? root.toLowerCase() : root);
  return withRunLock(runStateDir, () => {
    const file = path.join(runStateDir, "pipeline-roots.json");
    assertContained(runStateDir, file);
    let current = [];
    try {
      current = parseRootList(JSON.parse(readBoundedFile(file)));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const next = current.filter(root => keyOf(root) !== keyOf(resolvedRoot));
    next.push(resolvedRoot);
    const bounded = next.slice(-MAX_PROJECT_ROOTS);
    atomicWriteJson(file, bounded);
    return bounded;
  });
}

export function listRuns(projectRoot, { now = Date.now, maxRuns = MAX_LISTED_RUNS } = {}) {
  validateProjectRoot(projectRoot);
  const tempRoot = path.resolve(projectRoot, TEMPORARY_DIR);
  let entries;
  try {
    entries = fs.readdirSync(tempRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const at = currentTime(now);
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
    const runDir = path.join(tempRoot, entry.name);
    let run;
    try {
      const runFile = runJsonPath(runDir);
      assertContained(runDir, runFile);
      run = JSON.parse(readBoundedFile(runFile));
    } catch {
      continue;
    }
    if (!run || typeof run !== "object" || Array.isArray(run)) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(runJsonPath(runDir)).mtimeMs;
    } catch {
      mtime = 0;
    }
    candidates.push({
      runId: entry.name,
      createdAt: Number.isFinite(run.createdAt) ? run.createdAt : null,
      updatedAt: Number.isFinite(run.updatedAt) ? run.updatedAt : null,
      mtime,
    });
  }
  candidates.sort((left, right) => {
    const leftTime = left.createdAt ?? left.updatedAt ?? left.mtime;
    const rightTime = right.createdAt ?? right.updatedAt ?? right.mtime;
    if (rightTime !== leftTime) return rightTime - leftTime;
    return right.runId.localeCompare(left.runId);
  });
  const limit = Number.isFinite(maxRuns)
    ? Math.max(0, Math.min(MAX_LISTED_RUNS, Math.floor(maxRuns)))
    : MAX_LISTED_RUNS;
  const statuses = [];
  for (const candidate of candidates.slice(0, limit)) {
    try {
      statuses.push(getRunStatus(projectRoot, candidate.runId, { now: () => at }));
    } catch {
      // A broken run folder is ignored so one bad run never hides the others.
    }
  }
  return statuses;
}
