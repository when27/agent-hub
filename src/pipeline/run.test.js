import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_LISTED_RUNS,
  MAX_WORKERS,
  STAGES,
  TEMPORARY_DIR,
  assertContained,
  compileRun,
  getRunStatus,
  initRun,
  listRuns,
  readBoundedFile,
  readProjectRoots,
  registerProjectRoot,
  resolveRunDir,
  submitDebloatReport,
  submitWorkerReport,
} from "./run.js";
import {
  BILLBOARD_SLOTS,
  readBillboardContext,
  readBillboardNotes,
  startPatchCycle,
  submitBillboardNote,
  submitFinalVerdict,
  vaultDirForRun,
} from "./billboard.js";
import { acquireFolderLock } from "./locks.js";
import * as pipeline from "./index.js";

function tempProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-run-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function tempState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const readJson = filePath => JSON.parse(fs.readFileSync(filePath, "utf8"));
const runDirOf = (root, runId = "run_01") => path.join(root, TEMPORARY_DIR, runId);
const readRun = (root, runId = "run_01") => readJson(path.join(runDirOf(root, runId), "run.json"));
const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const dirLink = (target, linkPath) => fs.symlinkSync(
  target,
  linkPath,
  process.platform === "win32" ? "junction" : "dir",
);

function writeLegacyRun(root, { runId = "run_01", assignments = [], workerPaths = {} } = {}) {
  const runDir = path.join(root, TEMPORARY_DIR, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const slots = Object.fromEntries(BILLBOARD_SLOTS.map((slot) => [slot, {
    status: "pending",
    model: "",
    submittedAt: null,
  }]));
  const workers = Object.fromEntries(Array.from({ length: MAX_WORKERS }, (_, index) => {
    const workerId = `worker_0${index + 1}`;
    return [workerId, {
      workerId,
      status: "pending",
      owner: "",
      task: "",
      paths: Array.isArray(workerPaths[workerId]) ? [...workerPaths[workerId]] : [],
      reportPath: null,
      reportedAt: null,
      filesTouched: [],
      outOfScopeFiles: [],
    }];
  }));
  const run = {
    version: 1,
    runId,
    preset: "high",
    stage: "implement",
    status: "active",
    createdAt: 100,
    updatedAt: 100,
    patchCycle: 0,
    maxPatchCycles: 2,
    assignments,
    workers,
    compiled: null,
    billboard: { cycle: 0, unlocked: false, unlockedAt: null, slots },
    verdict: null,
  };
  fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  return runDir;
}

test("resolveRunDir validates ids (rejecting run_00) and always stays under temporary", (t) => {
  const root = tempProject(t);
  const resolved = resolveRunDir(root, "run_01");
  assert.equal(path.normalize(resolved), path.normalize(path.join(root, "temporary", "run_01")));
  assert.equal(
    path.normalize(resolveRunDir(root, "run_9999")),
    path.normalize(path.join(root, "temporary", "run_9999")),
  );
  for (const bad of ["../run_01", "run_00", "run_1", "run_00001", "run_10000", "run_01/..", "", null, "evil"]) {
    assert.throws(() => resolveRunDir(root, bad), error => error.code === "INVALID_RUN_ID", String(bad));
  }
  assert.throws(() => resolveRunDir("", "run_01"), error => error.code === "INVALID_PROJECT_ROOT");
});

test("initRun creates the full workspace, locks assignments, preserves tasks and returns sanitized status", (t) => {
  const root = tempProject(t);
  const at = 10_000;
  const status = initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Implement feature X.",
    assignments: [
      { workerId: "worker_01", paths: ["src/a"], owner: "owner-a", task: "Build A" },
      { workerId: "worker_02", paths: ["src\\b//"], owner: "owner-b", task: "Build B" },
    ],
    lockTtlMs: 60_000,
    now: () => at,
  });
  assert.equal(status.runId, "run_01");
  assert.equal(status.preset, "high");
  assert.equal(status.stage, "implement");
  assert.equal(status.status, "active");
  assert.equal(status.patchCycle, 0);
  assert.equal(status.maxPatchCycles, 2);
  assert.deepEqual(Object.keys(status.workers), [
    "worker_01", "worker_02", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
  assert.deepEqual(status.workers.worker_01.paths, ["src/a"]);
  assert.equal(status.workers.worker_01.owner, "owner-a");
  assert.equal(status.workers.worker_01.task, "Build A");
  assert.deepEqual(status.workers.worker_02.paths, ["src/b"]);
  assert.equal(status.workers.worker_02.task, "Build B");
  assert.equal(status.workers.worker_03.status, "unassigned");
  assert.equal(status.workerLimit, 6);
  assert.deepEqual(status.activeWorkerIds, ["worker_01", "worker_02"]);
  assert.equal(status.activeWorkerCount, 2);
  assert.deepEqual(status.unassignedWorkerIds, ["worker_03", "worker_04", "worker_05", "worker_06"]);
  assert.equal(status.locks.active.length, 2);
  assert.equal(status.locks.expired.length, 0);
  assert.equal(status.compiled, null);
  assert.equal(status.billboard.completedCount, 0);
  assert.equal(status.billboard.unlocked, false);
  assert.equal(status.billboard.totalSlots, 4);
  assert.equal(status.verdict, null);

  const runDir = runDirOf(root);
  assert.equal(fs.readFileSync(path.join(runDir, "task_spec.md"), "utf8"), "Implement feature X.");
  assert.ok(fs.existsSync(path.join(runDir, "run.json")));
  assert.ok(fs.existsSync(path.join(runDir, "locks.json")));
  assert.ok(fs.existsSync(path.join(runDir, "billboard")));
  for (let index = 1; index <= MAX_WORKERS; index += 1) {
    const workerId = `worker_0${index}`;
    assert.equal(fs.statSync(path.join(runDir, workerId, "scratch")).isDirectory(), true);
  }
  const run = readRun(root);
  assert.equal(run.assignments.length, 2);
  assert.equal(run.assignments[0].task, "Build A");
  assert.equal(run.workers.worker_01.task, "Build A");
  assert.equal(run.workers.worker_02.owner, "owner-b");
  assert.equal(run.workers.worker_03.status, "unassigned");
  assert.equal(run.workerLimit, 6);
  assert.deepEqual(run.billboard.slots.glm, {
    status: "pending",
    model: "",
    submittedAt: null,
  });
});

test("initRun validates all inputs before writing anything", (t) => {
  const root = tempProject(t);
  const notCreated = () => assert.equal(fs.existsSync(path.join(root, "temporary")), false);
  for (const preset of [undefined, null, "", "none", "HIGH", "ultra"]) {
    assert.throws(
      () => initRun(root, { runId: "run_01", preset, taskSpec: "x" }),
      error => error.code === "INVALID_PRESET",
      String(preset),
    );
    notCreated();
  }
  assert.throws(
    () => initRun(root, { runId: "run_01", preset: "high", taskSpec: "   " }),
    error => error.code === "INVALID_TASK_SPEC",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "low",
      taskSpec: "x",
      assignments: [
        { workerId: "worker_01", paths: ["src/a"] },
        { workerId: "worker_02", paths: ["src/b"] },
        { workerId: "worker_03", paths: ["src/c"] },
      ],
    }),
    error => error.code === "WORKER_LIMIT",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "low",
      taskSpec: "x",
      assignments: [{ workerId: "worker_03", paths: ["src/a"] }],
    }),
    error => error.code === "WORKER_LIMIT",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [{ workerId: "worker_01", paths: ["../secret"] }],
    }),
    error => error.code === "INVALID_PATH",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [{ workerId: "worker_01", paths: ["./C:/src"] }],
    }),
    error => error.code === "INVALID_PATH",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [{ workerId: "worker_01", paths: ["temporary/run_02"] }],
    }),
    error => error.code === "INVALID_PATH",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [{ workerId: "worker_01", paths: [] }],
    }),
    error => error.code === "INVALID_PATHS",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [
        { workerId: "worker_01", paths: ["src/a"] },
        { workerId: "worker_01", paths: ["src/b"] },
      ],
    }),
    error => error.code === "DUPLICATE_WORKER",
  );
  notCreated();
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "x",
      assignments: [{ workerId: "worker_01", paths: ["src/a"] }],
      lockTtlMs: 10,
    }),
    error => error.code === "INVALID_TTL",
  );
  notCreated();
  assert.throws(
    () => initRun(root, { runId: "../bad", preset: "high", taskSpec: "x" }),
    error => error.code === "INVALID_RUN_ID",
  );
  notCreated();
  assert.throws(
    () => initRun(root, { runId: "run_00", preset: "high", taskSpec: "x" }),
    error => error.code === "INVALID_RUN_ID",
  );
  notCreated();
});

test("initRun rejects overlapping assignments before writing", (t) => {
  const root = tempProject(t);
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "Overlap",
      assignments: [
        { workerId: "worker_01", paths: ["src/a"] },
        { workerId: "worker_02", paths: ["src/a/nested"] },
      ],
    }),
    error => {
      assert.equal(error.code, "PATH_OVERLAP");
      assert.deepEqual(error.workers, ["worker_01", "worker_02"]);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(root, "temporary")), false);
  assert.throws(
    () => initRun(root, {
      runId: "run_01",
      preset: "high",
      taskSpec: "Root overlap",
      assignments: [
        { workerId: "worker_01", paths: ["."] },
        { workerId: "worker_02", paths: ["src/a"] },
      ],
    }),
    error => error.code === "PATH_OVERLAP",
  );
  assert.equal(fs.existsSync(path.join(root, "temporary")), false);

  const status = initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "No overlap",
    assignments: [
      { workerId: "worker_01", paths: ["src/a"] },
      { workerId: "worker_02", paths: ["src/ab"] },
    ],
    now: () => 500,
  });
  assert.equal(status.locks.active.length, 2);
  assert.throws(
    () => initRun(root, { runId: "run_01", preset: "high", taskSpec: "Again" }),
    error => error.code === "RUN_EXISTS",
  );
});

test("initRun requires explicit preset, allows empty assignments and atomically allocates sequential ids", (t) => {
  const root = tempProject(t);
  assert.throws(
    () => initRun(root, { taskSpec: "No preset" }),
    error => error.code === "INVALID_PRESET",
  );
  assert.equal(fs.existsSync(path.join(root, "temporary")), false);

  const first = initRun(root, { preset: "high", taskSpec: "First run", now: () => 1100 });
  assert.equal(first.runId, "run_01");
  assert.equal(first.preset, "high");
  assert.equal(first.workerLimit, 6);
  assert.equal(first.activeWorkerCount, 0);
  assert.deepEqual(first.activeWorkerIds, []);
  assert.deepEqual(first.unassignedWorkerIds, [
    "worker_01", "worker_02", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
  for (const workerId of first.unassignedWorkerIds) {
    assert.equal(first.workers[workerId].status, "unassigned");
    assert.deepEqual(first.workers[workerId].paths, []);
  }
  assert.equal(first.locks.active.length, 0);
  assert.deepEqual(readJson(path.join(runDirOf(root), "locks.json")), { version: 1, locks: [] });

  const second = initRun(root, { preset: "high", taskSpec: "Second run", now: () => 2200 });
  assert.equal(second.runId, "run_02");
  const low = initRun(root, {
    preset: "low",
    taskSpec: "Small run",
    assignments: [{ workerId: "worker_01", paths: ["src/a"] }],
    now: () => 3300,
  });
  assert.equal(low.runId, "run_03");
  assert.equal(low.maxPatchCycles, 0);
  assert.equal(low.workers.worker_03, undefined);
  assert.equal(low.workers.worker_02.status, "unassigned");
  assert.equal(low.workers.worker_01.status, "pending");
  assert.equal(low.workerLimit, 2);
  assert.deepEqual(low.activeWorkerIds, ["worker_01"]);
  assert.equal(low.activeWorkerCount, 1);
  assert.deepEqual(low.unassignedWorkerIds, ["worker_02"]);
  assert.ok(fs.existsSync(path.join(runDirOf(root, "run_03"), "worker_02", "scratch")));
  assert.equal(fs.existsSync(path.join(runDirOf(root, "run_03"), "worker_03")), false);

  const runs = listRuns(root, { now: () => 4000 });
  assert.deepEqual(runs.map(run => run.runId), ["run_03", "run_02", "run_01"]);
  assert.equal(runs[0].locks.active.length, 1);

  // An existing run_01 folder makes auto-allocation skip to run_02 without colliding.
  const collisionRoot = tempProject(t);
  fs.mkdirSync(path.join(collisionRoot, "temporary", "run_01"), { recursive: true });
  const skipped = initRun(collisionRoot, { preset: "high", taskSpec: "Next", now: () => 500 });
  assert.equal(skipped.runId, "run_02");
});

test("one-assignment Medium activates one worker, six assignments succeed and a seventh fails before writing", (t) => {
  const root = tempProject(t);
  const medium = initRun(root, {
    runId: "run_01",
    preset: "medium",
    taskSpec: "Incremental",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "A" }],
    now: () => 1000,
  });
  assert.equal(medium.workerLimit, 6);
  assert.equal(medium.activeWorkerCount, 1);
  assert.deepEqual(medium.activeWorkerIds, ["worker_01"]);
  assert.deepEqual(medium.unassignedWorkerIds, [
    "worker_02", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
  assert.equal(medium.workers.worker_01.status, "pending");
  for (const workerId of medium.unassignedWorkerIds) {
    assert.equal(medium.workers[workerId].status, "unassigned");
    assert.deepEqual(medium.workers[workerId].paths, []);
    assert.equal(fs.statSync(path.join(runDirOf(root), workerId, "scratch")).isDirectory(), true);
  }
  assert.equal(readRun(root).workerLimit, 6);

  const sixRoot = tempProject(t);
  const sixAssignments = Array.from({ length: 6 }, (_, index) => ({
    workerId: `worker_0${index + 1}`,
    paths: [`src/p${index + 1}`],
    task: `Task ${index + 1}`,
  }));
  const six = initRun(sixRoot, {
    runId: "run_01",
    preset: "medium",
    taskSpec: "Six workers",
    assignments: sixAssignments,
    now: () => 1000,
  });
  assert.equal(six.activeWorkerCount, 6);
  assert.deepEqual(six.activeWorkerIds, [
    "worker_01", "worker_02", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
  assert.deepEqual(six.unassignedWorkerIds, []);
  assert.equal(six.locks.active.length, 6);

  const badRoot = tempProject(t);
  assert.throws(
    () => initRun(badRoot, {
      runId: "run_01",
      preset: "medium",
      taskSpec: "Seven workers",
      assignments: [...sixAssignments, { workerId: "worker_07", paths: ["src/p7"] }],
    }),
    (error) => error.code === "WORKER_LIMIT",
  );
  assert.equal(fs.existsSync(path.join(badRoot, "temporary")), false);

  const outOfRangeRoot = tempProject(t);
  assert.throws(
    () => initRun(outOfRangeRoot, {
      runId: "run_01",
      preset: "medium",
      taskSpec: "Out of range",
      assignments: [{ workerId: "worker_07", paths: ["src/p7"] }],
    }),
    (error) => error.code === "INVALID_WORKER_ID",
  );
  assert.equal(fs.existsSync(path.join(outOfRangeRoot, "temporary")), false);
});

test("a later folder lock activates an unassigned slot and enables its report", (t) => {
  const root = tempProject(t);
  initRun(root, {
    runId: "run_01",
    preset: "medium",
    taskSpec: "Incremental lock activation",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "A" }],
    lockTtlMs: 60_000,
    now: () => 1000,
  });
  const runDir = runDirOf(root);
  const beforeRun = fs.readFileSync(path.join(runDir, "run.json"), "utf8");
  assert.throws(
    () => submitWorkerReport(root, "run_01", {
      workerId: "worker_04",
      filesTouched: ["src/d/x.js"],
      now: () => 1200,
    }),
    (error) => error.code === "WORKER_UNASSIGNED",
  );
  assert.equal(fs.existsSync(path.join(runDir, "worker_04", "report.md")), false);
  assert.equal(fs.readFileSync(path.join(runDir, "run.json"), "utf8"), beforeRun);
  assert.equal(getRunStatus(root, "run_01", { now: () => 1200 }).workers.worker_04.status, "unassigned");

  const acquired = acquireFolderLock(runDir, {
    workerId: "worker_04",
    paths: ["src/d"],
    owner: "owner-d",
    ttlMs: 60_000,
    now: () => 2000,
  });
  assert.deepEqual(acquired.lock.paths, ["src/d"]);
  const activated = getRunStatus(root, "run_01", { now: () => 2000 });
  assert.equal(activated.workers.worker_04.status, "pending");
  assert.deepEqual(activated.workers.worker_04.paths, ["src/d"]);
  assert.equal(activated.workers.worker_04.owner, "owner-d");
  assert.deepEqual(activated.activeWorkerIds, ["worker_01", "worker_04"]);
  assert.equal(activated.activeWorkerCount, 2);
  assert.deepEqual(activated.unassignedWorkerIds, ["worker_02", "worker_03", "worker_05", "worker_06"]);
  assert.equal(readRun(root).workers.worker_04.status, "pending");
  assert.deepEqual(readRun(root).workers.worker_04.paths, ["src/d"]);

  const result = submitWorkerReport(root, "run_01", {
    workerId: "worker_04",
    filesTouched: ["src/d/x.js"],
    notes: "Done D.",
    now: () => 3000,
  });
  assert.equal(result.reportPath, "worker_04/report.md");
  assert.equal(result.lockReleased, true);
  assert.deepEqual(result.outOfScopeFiles, []);
  const reported = getRunStatus(root, "run_01", { now: () => 3000 });
  assert.equal(reported.workers.worker_04.status, "reported");
  assert.deepEqual(reported.activeWorkerIds, ["worker_01", "worker_04"]);
  assert.deepEqual(reported.unassignedWorkerIds, ["worker_02", "worker_03", "worker_05", "worker_06"]);
});

test("legacy run records with six pending workers load meaningfully without being rewritten", (t) => {
  const root = tempProject(t);
  const legacyDir = writeLegacyRun(root, {
    assignments: [{ workerId: "worker_02", paths: ["src/b"], owner: "owner-b", task: "B" }],
    workerPaths: { worker_02: ["src/b"] },
  });
  const before = fs.readFileSync(path.join(legacyDir, "run.json"), "utf8");
  const status = getRunStatus(root, "run_01", { now: () => 5000 });
  assert.equal(status.preset, "high");
  assert.equal(status.workerLimit, 6);
  assert.equal(Object.keys(status.workers).length, 6);
  for (const worker of Object.values(status.workers)) assert.equal(worker.status, "pending");
  assert.deepEqual(status.activeWorkerIds, ["worker_02"]);
  assert.equal(status.activeWorkerCount, 1);
  assert.deepEqual(status.unassignedWorkerIds, [
    "worker_01", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
  assert.equal(fs.readFileSync(path.join(legacyDir, "run.json"), "utf8"), before);
  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "worker_03", filesTouched: ["src/c/x.js"], now: () => 5000 }),
    (error) => error.code === "WORKER_UNASSIGNED",
  );
  assert.equal(fs.readFileSync(path.join(legacyDir, "run.json"), "utf8"), before);

  const emptyRoot = tempProject(t);
  writeLegacyRun(emptyRoot);
  const empty = getRunStatus(emptyRoot, "run_01", { now: () => 5000 });
  assert.equal(empty.workerLimit, 6);
  assert.equal(empty.activeWorkerCount, 0);
  assert.deepEqual(empty.activeWorkerIds, []);
  assert.deepEqual(empty.unassignedWorkerIds, [
    "worker_01", "worker_02", "worker_03", "worker_04", "worker_05", "worker_06",
  ]);
});

test("listRuns returns empty when temporary is missing and skips invalid folders", (t) => {
  const root = tempProject(t);
  assert.deepEqual(listRuns(root), []);
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Valid", now: () => 100 });
  const temporary = path.join(root, "temporary");
  fs.mkdirSync(path.join(temporary, "run_99"), { recursive: true });
  fs.mkdirSync(path.join(temporary, "run_00"), { recursive: true });
  fs.mkdirSync(path.join(temporary, "not_a_run"), { recursive: true });
  fs.mkdirSync(path.join(temporary, "run_bad"), { recursive: true });
  fs.writeFileSync(path.join(temporary, "run_99", "run.json"), "{ broken");
  fs.writeFileSync(path.join(temporary, "run_00", "run.json"), "{}");
  fs.writeFileSync(path.join(temporary, "not_a_run", "run.json"), "{}");
  const runs = listRuns(root);
  assert.deepEqual(runs.map(run => run.runId), ["run_01"]);
});

test("listRuns caps results to the newest 25 runs per project root", (t) => {
  const root = tempProject(t);
  const temporary = path.join(root, TEMPORARY_DIR);
  fs.mkdirSync(temporary, { recursive: true });
  for (let index = 1; index <= 30; index += 1) {
    const runId = `run_${String(index).padStart(2, "0")}`;
    const runDir = path.join(temporary, runId);
    fs.mkdirSync(runDir);
    const run = {
      version: 1,
      runId,
      preset: "high",
      stage: "implement",
      status: "active",
      createdAt: index,
      updatedAt: index,
      workers: {},
      compiled: null,
      billboard: { cycle: 0, unlocked: false, unlockedAt: null, slots: {} },
      verdict: null,
    };
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  }
  const runs = listRuns(root);
  assert.equal(runs.length, MAX_LISTED_RUNS);
  assert.equal(runs[0].runId, "run_30");
  assert.equal(runs[24].runId, "run_06");
  assert.equal(listRuns(root, { maxRuns: 3 }).length, 3);
  assert.deepEqual(listRuns(root, { maxRuns: 0 }), []);
});

test("submitWorkerReport writes structured report, flags out-of-scope files and releases the lock", (t) => {
  const root = tempProject(t);
  initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Do work",
    assignments: [{ workerId: "worker_01", paths: ["src/feature"], owner: "owner", task: "Build feature" }],
    lockTtlMs: 60_000,
    now: () => 1000,
  });
  const result = submitWorkerReport(root, "run_01", {
    workerId: "worker_01",
    filesTouched: ["src\\feature\\a.js", "src/other.js"],
    requirementsMet: ["Added feature"],
    requirementsSkipped: ["Did not update docs"],
    commands: [{ command: "node --test", exitCode: 0 }, "npm run lint"],
    assumptions: ["API stays unchanged"],
    notes: "Ready for review.",
    now: () => 2000,
  });
  assert.deepEqual(result, {
    workerId: "worker_01",
    reportPath: "worker_01/report.md",
    lockReleased: true,
    outOfScopeFiles: ["src/other.js"],
  });
  const reportFile = path.join(runDirOf(root), result.reportPath);
  const report = fs.readFileSync(reportFile, "utf8");
  assert.match(report, /## Files Touched/);
  assert.match(report, /## Requirements Met/);
  assert.match(report, /## Requirements Skipped/);
  assert.match(report, /## Commands & Exit Codes/);
  assert.match(report, /## Known Assumptions/);
  assert.match(report, /## Notes/);
  assert.match(report, /src\/feature\/a\.js/);
  assert.match(report, /src\/other\.js/);
  assert.match(report, /Added feature/);
  assert.match(report, /Did not update docs/);
  assert.match(report, /node --test \(exit code: 0\)/);
  assert.match(report, /npm run lint/);
  assert.match(report, /API stays unchanged/);
  assert.match(report, /Ready for review\./);
  const run = readRun(root);
  assert.equal(run.workers.worker_01.status, "reported");
  assert.equal(run.workers.worker_01.task, "Build feature");
  assert.equal(run.workers.worker_01.reportPath, "worker_01/report.md");
  assert.equal(run.workers.worker_01.reportedAt, 2000);
  assert.deepEqual(run.workers.worker_01.filesTouched, ["src/feature/a.js", "src/other.js"]);
  assert.deepEqual(run.workers.worker_01.outOfScopeFiles, ["src/other.js"]);
  const status = getRunStatus(root, "run_01", { now: () => 2000 });
  assert.equal(status.locks.active.length, 0);
});

test("submitWorkerReport treats root '.' as out of scope for a folder-assigned worker", (t) => {
  const root = tempProject(t);
  initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Scope check",
    assignments: [{ workerId: "worker_01", paths: ["src/a"] }],
    now: () => 1000,
  });
  const result = submitWorkerReport(root, "run_01", {
    workerId: "worker_01",
    filesTouched: ["."],
    now: () => 1200,
  });
  assert.deepEqual(result.outOfScopeFiles, ["."]);
  assert.deepEqual(readRun(root).workers.worker_01.outOfScopeFiles, ["."]);

  initRun(root, {
    runId: "run_02",
    preset: "high",
    taskSpec: "Root scope",
    assignments: [{ workerId: "worker_01", paths: ["."] }],
    now: () => 1000,
  });
  const rootAssigned = submitWorkerReport(root, "run_02", {
    workerId: "worker_01",
    filesTouched: ["src/a/file.js"],
    now: () => 1200,
  });
  assert.deepEqual(rootAssigned.outOfScopeFiles, []);
});

test("submitWorkerReport can keep the lock and rejects invalid or unknown workers", (t) => {
  const root = tempProject(t);
  initRun(root, {
    runId: "run_01",
    preset: "low",
    taskSpec: "Small work",
    assignments: [{ workerId: "worker_01", paths: ["src/a"] }],
    now: () => 1000,
  });
  const kept = submitWorkerReport(root, "run_01", {
    workerId: "worker_01",
    filesTouched: ["src/a/file.js"],
    releaseLock: false,
    now: () => 1500,
  });
  assert.equal(kept.lockReleased, false);
  assert.equal(getRunStatus(root, "run_01", { now: () => 1500 }).locks.active.length, 1);
  assert.deepEqual(kept.outOfScopeFiles, []);

  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "worker_07", filesTouched: [] }),
    error => error.code === "INVALID_WORKER_ID",
  );
  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "../worker_01", filesTouched: [] }),
    error => error.code === "INVALID_WORKER_ID",
  );
  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "worker_03", filesTouched: [] }),
    error => error.code === "UNKNOWN_WORKER",
  );
  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "worker_01", filesTouched: "src/a/x.js" }),
    error => error.code === "INVALID_FILES",
  );
  assert.throws(
    () => submitWorkerReport(root, "run_01", { workerId: "worker_01", filesTouched: ["src/../secret.js"] }),
    error => error.code === "INVALID_PATH",
  );
});

test("compileRun writes cycle-bound combined diff, compiled brief and sha256 digest", async (t) => {
  const root = tempProject(t);
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Compile me", now: () => 1000 });
  const diffText = "diff --git a/src/a.js b/src/a.js\n+const a = 1;\n";
  const digest = sha256(diffText);
  const compiled = await compileRun(root, "run_01", {
    compiledBrief: "# Compiled Brief\nWorker claim.",
    diffText,
    testOutput: "ok 1 - works\n",
    discrepancies: ["worker_01 claimed src/b.js but diff omits it"],
    baseRef: "main",
    now: () => 3000,
  });
  assert.equal(compiled.runId, "run_01");
  assert.equal(compiled.stage, "billboard");
  assert.equal(compiled.status, "active");
  assert.equal(compiled.at, 3000);
  assert.equal(compiled.cycle, 0);
  assert.equal(compiled.baseRef, "main");
  assert.equal(compiled.diffBytes, Buffer.byteLength(diffText, "utf8"));
  assert.equal(compiled.diffSha256, digest);
  assert.equal(compiled.discrepancyCount, 1);
  assert.equal(compiled.hasTestOutput, true);
  const runDir = runDirOf(root);
  assert.equal(fs.readFileSync(path.join(runDir, "combined.diff"), "utf8"), diffText);
  const brief = fs.readFileSync(path.join(runDir, "compiled_brief.md"), "utf8");
  assert.match(brief, /Compiled Brief/);
  assert.match(brief, /## Discrepancies/);
  assert.match(brief, /src\/b\.js/);
  assert.match(brief, /## Test Output/);
  assert.match(brief, /ok 1 - works/);
  const run = readRun(root);
  assert.equal(run.stage, "billboard");
  assert.deepEqual(run.compiled, {
    at: 3000,
    cycle: 0,
    baseRef: "main",
    diffBytes: Buffer.byteLength(diffText, "utf8"),
    diffSha256: digest,
    discrepancyCount: 1,
    hasTestOutput: true,
  });
});

test("compileRun uses generateDiff, prefers diffText, and omits empty test output", async (t) => {
  const root = tempProject(t);
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Diff me", now: () => 1000 });
  let calls = 0;
  const compiled = await compileRun(root, "run_01", {
    compiledBrief: "Brief only",
    generateDiff: async ({ projectRoot, runId, baseRef }) => {
      calls += 1;
      assert.equal(projectRoot, root);
      assert.equal(runId, "run_01");
      assert.equal(baseRef, "HEAD");
      return "diff --git a/x b/x\n+y\n";
    },
    now: () => 2000,
  });
  assert.equal(calls, 1);
  assert.equal(compiled.cycle, 0);
  assert.equal(compiled.diffSha256, sha256("diff --git a/x b/x\n+y\n"));
  assert.equal(compiled.hasTestOutput, false);
  assert.equal(compiled.discrepancyCount, 0);
  const brief = fs.readFileSync(path.join(runDirOf(root), "compiled_brief.md"), "utf8");
  assert.equal(brief.includes("## Test Output"), false);
  assert.equal(brief.includes("## Discrepancies"), false);

  let shouldNotRun = false;
  const second = await compileRun(root, "run_01", {
    compiledBrief: "Prefers diffText",
    diffText: "diff --git a/y b/y\n+z\n",
    generateDiff: async () => {
      shouldNotRun = true;
      return "wrong";
    },
    now: () => 2500,
  });
  assert.equal(shouldNotRun, false);
  assert.equal(second.cycle, 0);
  assert.equal(second.diffSha256, sha256("diff --git a/y b/y\n+z\n"));
  assert.equal(fs.readFileSync(path.join(runDirOf(root), "combined.diff"), "utf8"), "diff --git a/y b/y\n+z\n");
});

test("compileRun refuses missing brief, missing or empty diff and unknown runs", async (t) => {
  const root = tempProject(t);
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "x", diffText: "d" }),
    error => error.code === "RUN_NOT_FOUND",
  );
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Errors", now: () => 1000 });
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "  ", diffText: "diff" }),
    error => error.code === "BRIEF_REQUIRED",
  );
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "brief", diffText: "" }),
    error => error.code === "DIFF_REQUIRED",
  );
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "brief", diffText: " \n\t " }),
    error => error.code === "DIFF_REQUIRED",
  );
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "brief", generateDiff: async () => "   " }),
    error => error.code === "DIFF_REQUIRED",
  );
  assert.equal(fs.existsSync(path.join(runDirOf(root), "combined.diff")), false);
  assert.equal(readRun(root).stage, "implement");
});

test("compileRun refuses escalated and completed runs", async (t) => {
  const root = tempProject(t);
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Status gate", now: () => 1000 });
  await compileRun(root, "run_01", { compiledBrief: "Brief", diffText: "diff --git a/a b/a\n+x\n", now: () => 1100 });
  const runFile = path.join(runDirOf(root), "run.json");

  const escalated = JSON.parse(fs.readFileSync(runFile, "utf8"));
  escalated.status = "escalated";
  fs.writeFileSync(runFile, `${JSON.stringify(escalated, null, 2)}\n`);
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "Again", diffText: "diff --git a/b b/b\n+y\n" }),
    error => error.code === "PATCH_CAP_REACHED",
  );

  const completed = JSON.parse(fs.readFileSync(runFile, "utf8"));
  completed.status = "completed";
  fs.writeFileSync(runFile, `${JSON.stringify(completed, null, 2)}\n`);
  await assert.rejects(
    () => compileRun(root, "run_01", { compiledBrief: "Again", diffText: "diff --git a/c b/c\n+z\n" }),
    error => error.code === "RUN_COMPLETED",
  );
});

test("compileRun clears billboard submissions and verdict before swapping the diff", async (t) => {
  const root = tempProject(t);
  initRun(root, { runId: "run_01", preset: "high", taskSpec: "Recompile", now: () => 1000 });
  const runDir = runDirOf(root);
  const vaultDir = vaultDirForRun(runDir, tempState(t));
  const firstDiff = "diff --git a/src/a.js b/src/a.js\n+const a = 1;\n";
  await compileRun(root, "run_01", { compiledBrief: "First brief", diffText: firstDiff, now: () => 2000 });
  for (const slot of BILLBOARD_SLOTS) {
    submitBillboardNote(runDir, {
      slot,
      model: `${slot}-model`,
      summary: `${slot} review`,
      findings: [],
      now: () => 2500,
      vaultDir,
    });
  }
  submitFinalVerdict(runDir, {
    summary: "Needs another look",
    decisions: [],
    approvePush: false,
    now: () => 2600,
    vaultDir,
  });
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "note_glm.md")), true);
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "final_verdict.md")), true);

  const secondDiff = "diff --git a/src/a.js b/src/a.js\n+const a = 2;\n";
  const second = await compileRun(root, "run_01", {
    compiledBrief: "Second brief",
    diffText: secondDiff,
    now: () => 3000,
  });
  assert.equal(second.cycle, 0);
  assert.equal(second.diffSha256, sha256(secondDiff));
  const run = readRun(root);
  assert.equal(run.compiled.diffSha256, sha256(secondDiff));
  assert.equal(run.verdict, null);
  assert.equal(run.billboard.unlocked, false);
  assert.equal(run.billboard.unlockedAt, null);
  for (const slot of BILLBOARD_SLOTS) {
    assert.deepEqual(run.billboard.slots[slot], { status: "pending", model: "", submittedAt: null });
    assert.equal(fs.existsSync(path.join(runDir, "billboard", `note_${slot}.md`)), false);
  }
  assert.equal(fs.existsSync(path.join(runDir, "billboard", "final_verdict.md")), false);
  assert.equal(readBillboardContext(runDir).combinedDiff, secondDiff);
});

test("getRunStatus partitions locks, hides blind counts and note contents, and reports compiled state", async (t) => {
  const root = tempProject(t);
  initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Status",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "Task A" }],
    lockTtlMs: 10_000,
    now: () => 1000,
  });
  const runDir = runDirOf(root);
  const vaultDir = vaultDirForRun(runDir, tempState(t));
  await compileRun(root, "run_01", {
    compiledBrief: "Status brief",
    diffText: "diff --git a/a b/a\n+x\n",
    now: () => 2000,
  });
  submitBillboardNote(runDir, {
    slot: "glm",
    model: "glm-5.4",
    summary: "TOP SECRET NOTE BODY",
    findings: [{
      location: "src/a.js:1",
      issue: "Secret issue",
      severity: "blocking",
      evidence: "Calling x without guard throws ReferenceError on startup.",
    }],
    now: () => 2500,
    vaultDir,
  });
  const status = getRunStatus(root, "run_01", { now: () => 2000 });
  assert.equal(status.locks.active.length, 1);
  assert.equal(status.locks.expired.length, 0);
  assert.equal(status.compiled.at, 2000);
  assert.equal(status.compiled.cycle, 0);
  assert.equal(status.workers.worker_01.task, "Task A");
  assert.equal(status.billboard.completedCount, 1);
  assert.equal(status.billboard.unlocked, false);
  assert.deepEqual(status.billboard.slots.glm, {
    status: "locked",
    model: "glm-5.4",
    submittedAt: 2500,
  });
  assert.equal(Object.hasOwn(status.billboard.slots.glm, "findingCount"), false);
  assert.equal(Object.hasOwn(status.billboard.slots.glm, "blockingCount"), false);
  assert.equal(Object.hasOwn(status.billboard.slots.glm, "file"), false);
  assert.deepEqual(status.billboard.slots.qwen, { status: "pending", model: "", submittedAt: null });
  assert.equal(Object.hasOwn(status.billboard, "notes"), false);
  assert.equal(JSON.stringify(status).includes("TOP SECRET NOTE BODY"), false);
  assert.equal(JSON.stringify(status).includes("Secret issue"), false);

  const expired = getRunStatus(root, "run_01", { now: () => 20_000 });
  assert.equal(expired.locks.active.length, 0);
  assert.equal(expired.locks.expired.length, 1);
  assert.throws(
    () => getRunStatus(root, "run_99", { now: () => 2000 }),
    error => error.code === "RUN_NOT_FOUND",
  );
});

test("full run flow: reports, compile, blind billboard vault, verdict and status", async (t) => {
  const root = tempProject(t);
  const runDir = runDirOf(root);
  const vaultDir = vaultDirForRun(runDir, tempState(t));
  const started = initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Ship the feature",
    assignments: [
      { workerId: "worker_01", paths: ["src/a"], task: "A" },
      { workerId: "worker_02", paths: ["src/b"], task: "B" },
    ],
    now: () => 1000,
  });
  assert.equal(started.locks.active.length, 2);
  submitWorkerReport(root, "run_01", {
    workerId: "worker_01",
    filesTouched: ["src/a/index.js"],
    notes: "Done A.",
    now: () => 1100,
  });
  submitWorkerReport(root, "run_01", {
    workerId: "worker_02",
    filesTouched: ["src/b/index.js"],
    notes: "Done B.",
    now: () => 1200,
  });
  await compileRun(root, "run_01", {
    compiledBrief: "Both workers reported.",
    diffText: "diff --git a/src/a/index.js b/src/a/index.js\n+export const a = 1;\n",
    now: () => 1300,
  });
  for (const slot of BILLBOARD_SLOTS) {
    submitBillboardNote(runDir, {
      slot,
      model: `${slot}-model`,
      summary: `${slot} reviewed`,
      findings: [],
      now: () => 1400,
      vaultDir,
    });
    if (slot !== "opus") {
      assert.equal(fs.existsSync(path.join(runDir, "billboard", `note_${slot}.md`)), false);
    }
  }
  for (const slot of BILLBOARD_SLOTS) {
    assert.equal(fs.existsSync(path.join(runDir, "billboard", `note_${slot}.md`)), true);
  }
  const notes = readBillboardNotes(runDir, { vaultDir });
  assert.equal(Object.keys(notes.notes).length, 4);
  assert.deepEqual(notes.findings, []);
  const verdict = submitFinalVerdict(runDir, {
    summary: "Ready to push.",
    decisions: [],
    approvePush: true,
    now: () => 1500,
    vaultDir,
  });
  assert.equal(verdict.acceptedBlockers, 0);
  const approved = getRunStatus(root, "run_01", { now: () => 1550 });
  assert.equal(approved.stage, "debloat");
  assert.equal(approved.status, "active");
  assert.deepEqual(approved.debloat, { status: "pending" });
  submitDebloatReport(root, "run_01", { summary: "Nothing to remove.", now: () => 1580 });
  const status = getRunStatus(root, "run_01", { now: () => 1600 });
  assert.equal(status.stage, "ready_to_push");
  assert.equal(status.status, "completed");
  assert.equal(status.locks.active.length, 0);
  assert.equal(status.billboard.unlocked, true);
  assert.equal(status.billboard.completedCount, 4);
  assert.equal(status.billboard.slots.glm.file, "billboard/note_glm.md");
  assert.equal(status.billboard.slots.glm.findingCount, 0);
  assert.equal(status.billboard.slots.glm.blockingCount, 0);
  assert.equal(status.verdict.summary, "Ready to push.");
  assert.equal(status.verdict.approvePush, true);
  assert.deepEqual(STAGES.includes(status.stage), true);
});

/** A High run whose billboard is complete, ready for the final verdict. */
async function reviewedHighRun(t) {
  const root = tempProject(t);
  const runDir = runDirOf(root);
  const vaultDir = vaultDirForRun(runDir, tempState(t));
  initRun(root, {
    runId: "run_01",
    preset: "high",
    taskSpec: "Ship the feature",
    assignments: [{ workerId: "worker_01", paths: ["src/a"], task: "A" }],
    now: () => 1000,
  });
  submitWorkerReport(root, "run_01", { workerId: "worker_01", filesTouched: ["src/a/index.js"], now: () => 1100 });
  await compileRun(root, "run_01", { compiledBrief: "Done.", diffText: "diff --git a/x b/x\n+1\n", now: () => 1200 });
  for (const slot of BILLBOARD_SLOTS) {
    submitBillboardNote(runDir, { slot, model: slot, summary: "ok", findings: [], now: () => 1300, vaultDir });
  }
  const approve = () => submitFinalVerdict(runDir, {
    summary: "Approved.", decisions: [], approvePush: true, now: () => 1400, vaultDir,
  });
  return { root, runDir, approve };
}

test("an approved High run is cleared for push only by a verified debloat report", async (t) => {
  const { root, runDir, approve } = await reviewedHighRun(t);
  const submit = (report) => () => submitDebloatReport(root, "run_01", { now: () => 1500, ...report });

  assert.throws(submit({ summary: "Too early." }), { code: "DEBLOAT_NOT_DUE" });
  approve();
  assert.throws(submit({ summary: "  " }), { code: "SUMMARY_REQUIRED" });
  assert.throws(submit({ summary: "x", filesTouched: "src/a/index.js" }), { code: "INVALID_FILES" });
  assert.throws(submit({ summary: "x", commands: {} }), { code: "INVALID_COMMANDS" });
  assert.throws(submit({ summary: "x", filesTouched: ["../outside.js"] }));
  for (const commands of [[], [{ command: "npm test" }], [{ exitCode: 0 }], [{ command: " ", exitCode: 0 }], [{ command: "lint", exitCode: 0 }, { command: "npm test", exitCode: 1 }]]) {
    assert.throws(
      submit({ summary: "Removed a helper.", filesTouched: ["src/a/index.js"], commands }),
      { code: "DEBLOAT_UNVERIFIED" },
      JSON.stringify(commands),
    );
  }
  assert.equal(readRun(root).stage, "debloat", "a refused report leaves the run where it was");
  assert.equal(fs.existsSync(path.join(runDir, "debloat.md")), false);

  submit({
    summary: "Removed a helper nobody called.",
    filesTouched: ["src/a/index.js", "src/a/index.js"],
    commands: [{ command: "npm test", exitCode: 0 }],
  })();
  const status = getRunStatus(root, "run_01", { now: () => 1600 });
  assert.equal(status.stage, "ready_to_push");
  assert.equal(status.status, "completed");
  assert.deepEqual(status.debloat, {
    status: "done",
    summary: "Removed a helper nobody called.",
    filesTouched: ["src/a/index.js"],
    reportPath: "debloat.md",
    submittedAt: 1500,
  });
  const report = fs.readFileSync(path.join(runDir, "debloat.md"), "utf8");
  assert.match(report, /Removed a helper nobody called\./);
  assert.match(report, /npm test/);
  assert.throws(submit({ summary: "Again." }), { code: "DEBLOAT_NOT_DUE" });

  // Another verdict would reopen the run with its debloat report already in place.
  const before = readRun(root);
  assert.throws(approve, { code: "RUN_COMPLETED" });
  assert.deepEqual(readRun(root), before);
});

test("a patch cycle after the debloat step archives its report and asks for a new one", async (t) => {
  const { root, runDir, approve } = await reviewedHighRun(t);
  approve();
  submitDebloatReport(root, "run_01", { summary: "First pass.", now: () => 1500 });
  startPatchCycle(runDir, { reason: "Late bug", now: () => 1600 });
  assert.deepEqual(getRunStatus(root, "run_01", { now: () => 1700 }).debloat, { status: "pending" });
  assert.equal(fs.existsSync(path.join(runDir, "debloat.md")), false);
  assert.match(fs.readFileSync(path.join(runDir, "billboard", "cycle_0", "debloat.md"), "utf8"), /First pass\./);
});

test("a High run saved before the debloat step existed still goes straight to ready_to_push", async (t) => {
  const { root, runDir, approve } = await reviewedHighRun(t);
  const { debloat, ...older } = readRun(root);
  assert.deepEqual(debloat, { status: "pending" });
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify(older));
  approve();
  const status = getRunStatus(root, "run_01", { now: () => 1500 });
  assert.equal(status.stage, "ready_to_push");
  assert.equal(status.status, "completed");
  assert.equal(status.debloat, null);
});

test("registerProjectRoot records a bounded unique list of the last 20 project roots", (t) => {
  const stateDir = tempState(t);
  const roots = Array.from({ length: 22 }, (_, index) => path.join(stateDir, "projects", `p${index + 1}`));
  for (const root of roots) registerProjectRoot(stateDir, root);
  const file = path.join(stateDir, "run", "pipeline-roots.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.length, 20);
  assert.deepEqual(stored, roots.slice(2).map(root => path.resolve(root)));
  assert.deepEqual(readProjectRoots(stateDir), stored);
  assert.deepEqual(fs.readdirSync(path.join(stateDir, "run")), ["pipeline-roots.json"]);

  registerProjectRoot(stateDir, roots[5]);
  const afterDuplicate = readProjectRoots(stateDir);
  assert.equal(afterDuplicate.length, 20);
  assert.equal(afterDuplicate.at(-1), path.resolve(roots[5]));
});

test("assertContained and readBoundedFile reject symlinks, junctions, escapes and oversized files", (t) => {
  const root = tempProject(t);
  const runDir = path.join(root, TEMPORARY_DIR, "run_01");
  fs.mkdirSync(path.join(runDir, "billboard"), { recursive: true });
  const file = path.join(runDir, "billboard", "ok.md");
  fs.writeFileSync(file, "hello");
  assert.equal(assertContained(runDir, file), path.resolve(file));
  assert.equal(readBoundedFile(file), "hello");
  assert.throws(
    () => assertContained(runDir, path.join(root, "outside.txt")),
    error => error.code === "PATH_OUTSIDE_ROOT",
  );
  fs.writeFileSync(path.join(runDir, "big.txt"), "x".repeat(50));
  assert.throws(
    () => readBoundedFile(path.join(runDir, "big.txt"), 10),
    error => error.code === "FILE_TOO_LARGE",
  );
  assert.throws(
    () => readBoundedFile(path.join(runDir, "billboard")),
    error => error.code === "INVALID_FILE",
  );

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "SECRET");
  const link = path.join(runDir, "escape");
  try {
    dirLink(outside, link);
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    return;
  }
  assert.throws(
    () => assertContained(runDir, path.join(link, "secret.txt")),
    error => error.code === "SYMLINK_REJECTED",
  );
  assert.throws(
    () => readBoundedFile(link),
    error => error.code === "SYMLINK_REJECTED",
  );

  const secondRoot = tempProject(t);
  fs.mkdirSync(path.join(secondRoot, TEMPORARY_DIR), { recursive: true });
  dirLink(outside, path.join(secondRoot, TEMPORARY_DIR, "run_01"));
  assert.throws(
    () => resolveRunDir(secondRoot, "run_01"),
    error => error.code === "SYMLINK_REJECTED",
  );
});

test("index.js re-exports the pipeline public API", () => {
  for (const name of [
    "PRESET_IDS", "PRESETS", "getPreset", "normalizePreset", "formatPresetGuide",
    "PRESET_ROLE_SETTING_MAP", "PRESET_OVERRIDE_SETTING_KEYS", "formatPresetGuideFromSettings",
    "resolveRoleRoute", "presetWorkerLimit", "preflightPreset",
    "DEFAULT_LOCK_TTL_MS", "normalizeScopePath", "pathsOverlap", "readLocks", "acquireFolderLock",
    "withRunLock", "isDescendantPath",
    "BILLBOARD_SLOTS", "BILLBOARD_FILES", "validateFinding", "submitBillboardNote", "readBillboardNotes",
    "submitFinalVerdict", "startPatchCycle", "vaultDirForRun",
    "TEMPORARY_DIR", "MAX_WORKERS", "STAGES", "resolveRunDir", "assertContained", "readBoundedFile",
    "initRun", "submitWorkerReport", "compileRun", "getRunStatus", "listRuns", "registerProjectRoot",
  ]) {
    assert.notEqual(pipeline[name], undefined, name);
  }
});
