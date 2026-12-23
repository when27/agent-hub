import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_LOCK_TTL_MS,
  MAX_LOCK_TTL_MS,
  MIN_LOCK_TTL_MS,
  RUN_LOCK_STALE_MS,
  acquireFolderLock,
  atomicWriteJson,
  heartbeatFolderLock,
  isDescendantPath,
  normalizeScopePath,
  pathsOverlap,
  pruneExpiredLocks,
  readLocks,
  releaseFolderLock,
  runMutexPath,
  withRunLock,
} from "./locks.js";

function tempRun(t, { initialized = true, workers } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-locks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const runDir = path.join(root, "run_01");
  fs.mkdirSync(runDir, { recursive: true });
  if (initialized) {
    const run = {
      version: 1,
      runId: "run_01",
      workers: workers ?? {
        worker_01: { workerId: "worker_01", status: "pending", paths: [] },
        worker_02: { workerId: "worker_02", status: "pending", paths: [] },
      },
    };
    fs.writeFileSync(path.join(runDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`);
  }
  return { root, runDir };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test("normalizeScopePath normalizes relative paths and rejects unsafe input", () => {
  assert.equal(normalizeScopePath("./src\\app//index.js/"), "src/app/index.js");
  assert.equal(normalizeScopePath("  src/a//b/  "), "src/a/b");
  assert.equal(normalizeScopePath("."), ".");
  const invalid = [
    "",
    "   ",
    "/absolute/path",
    "C:/windows/path",
    "C:\\windows\\path",
    "./C:/src",
    "././C:/windows/path",
    "src/\0bad",
    "src/../secret",
    "..",
    "temporary/run_01",
    "temporary",
    ".git/config",
    "src/.git/config",
    ".git.",
    "src/temporary/file.txt",
    "src/new\nline",
    "src.",
    "src/a./file",
    "src/a.",
    "src/a /file",
    "src /a",
    "src/file:stream",
    "CON",
    "src/con.txt",
    "src/NUL.js",
    "src/COM1",
    "LPT9.log",
    null,
    42,
  ];
  for (const value of invalid) {
    assert.throws(() => normalizeScopePath(value), error => error.code === "INVALID_PATH", String(value));
  }
  assert.equal(normalizeScopePath("src/COM10"), "src/COM10");
  assert.equal(normalizeScopePath("src/file.name"), "src/file.name");
});

test("pathsOverlap handles parents, children, neighbours and root scope", () => {
  assert.equal(pathsOverlap("src/a", "src/a"), true);
  assert.equal(pathsOverlap("src/a", "src/a/file.js"), true);
  assert.equal(pathsOverlap("src/a/deep/file.js", "src/a"), true);
  assert.equal(pathsOverlap("src/a", "src/ab"), false);
  assert.equal(pathsOverlap("src/a", "src/b"), false);
  assert.equal(pathsOverlap(".", "src/a"), true);
  assert.equal(pathsOverlap("src/a", "."), true);
  assert.equal(pathsOverlap("src/A", "src/a", { caseInsensitive: true }), true);
  assert.equal(pathsOverlap("src/A", "src/a", { caseInsensitive: false }), false);
});

test("letter case separates two folders only where the usual file system does", () => {
  const ignoresCase = process.platform === "win32" || process.platform === "darwin";
  assert.equal(pathsOverlap("Src", "src/a.js"), ignoresCase);
  assert.equal(isDescendantPath("Src", "src/a.js"), ignoresCase);
});

test("isDescendantPath is one-way containment and rejects root as a child of a folder", () => {
  assert.equal(isDescendantPath("src/a", "src/a"), true);
  assert.equal(isDescendantPath("src/a", "src/a/file.js"), true);
  assert.equal(isDescendantPath("src/a", "src/a/deep/file.js"), true);
  assert.equal(isDescendantPath("src/a", "src/ab"), false);
  assert.equal(isDescendantPath("src/a", "src/b"), false);
  assert.equal(isDescendantPath("src/a", "."), false);
  assert.equal(isDescendantPath("src/a/file.js", "src/a"), false);
  assert.equal(isDescendantPath(".", "src/a"), true);
  assert.equal(isDescendantPath("src/A", "src/a/file.js", { caseInsensitive: true }), true);
  assert.equal(isDescendantPath("src/A", "src/a/file.js", { caseInsensitive: false }), false);
  assert.throws(() => isDescendantPath("../bad", "src/a"), error => error.code === "INVALID_PATH");
});

test("withRunLock holds a file mutex, is re-entrant and always removes its mutex", (t) => {
  const { runDir } = tempRun(t);
  const mutexFile = runMutexPath(runDir);
  let nestedResult;
  const result = withRunLock(runDir, () => {
    assert.equal(fs.existsSync(mutexFile), true);
    assert.match(fs.readFileSync(mutexFile, "utf8"), /^\d+:/);
    nestedResult = withRunLock(runDir, () => {
      assert.equal(fs.existsSync(mutexFile), true);
      return "nested";
    });
    return "outer";
  });
  assert.equal(result, "outer");
  assert.equal(nestedResult, "nested");
  assert.equal(fs.existsSync(mutexFile), false);
  assert.deepEqual(fs.readdirSync(runDir), ["run.json"]);

  assert.throws(
    () => withRunLock(runDir, () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(fs.existsSync(mutexFile), false);
});

test("withRunLock breaks a mutex left by a dead process or a stalled holder", (t) => {
  const { runDir } = tempRun(t);
  const mutexFile = runMutexPath(runDir);

  fs.writeFileSync(mutexFile, "999999:dead-owner");
  assert.equal(withRunLock(runDir, () => "dead-recovered"), "dead-recovered");
  assert.equal(fs.existsSync(mutexFile), false);

  fs.writeFileSync(mutexFile, `${process.pid}:stalled-owner`);
  const staleTime = new Date(Date.now() - RUN_LOCK_STALE_MS - 1000);
  fs.utimesSync(mutexFile, staleTime, staleTime);
  assert.equal(withRunLock(runDir, () => "stale-recovered"), "stale-recovered");
  assert.equal(fs.existsSync(mutexFile), false);
});

test("readLocks returns empty partitions when locks.json is absent", (t) => {
  const { runDir } = tempRun(t);
  assert.deepEqual(readLocks(runDir, { now: 1000 }), { active: [], expired: [] });
  assert.deepEqual(pruneExpiredLocks(runDir, { now: 1000 }), { active: [], expired: [] });
});

test("acquireFolderLock refuses a missing run.json and allows allowUninitialized for initRun", (t) => {
  const { runDir } = tempRun(t, { initialized: false });
  assert.throws(
    () => acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"] }),
    error => error.code === "RUN_NOT_FOUND",
  );
  assert.equal(fs.existsSync(path.join(runDir, "locks.json")), false);

  const acquired = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a"],
    allowUninitialized: true,
    now: () => 1000,
  });
  assert.match(acquired.lock.leaseToken, UUID_PATTERN);
  assert.equal(fs.existsSync(path.join(runDir, "locks.json")), true);
  assert.equal(fs.existsSync(path.join(runDir, "run.json")), false);
});

test("acquireFolderLock issues a leaseToken and updates run worker paths", (t) => {
  const { runDir } = tempRun(t);
  const acquired = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["./src\\a//"],
    owner: "owner one",
    ttlMs: 10_000,
    now: () => 2000,
  });
  assert.match(acquired.lock.leaseToken, UUID_PATTERN);
  const run = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8"));
  assert.deepEqual(run.workers.worker_01.paths, ["src/a"]);
  assert.equal(run.updatedAt, 2000);

  const renewed = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a", "src/b"],
    now: () => 3000,
    leaseToken: acquired.lock.leaseToken,
  });
  assert.equal(renewed.lock.leaseToken, acquired.lock.leaseToken);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")).workers.worker_01.paths,
    ["src/a", "src/b"],
  );
  assert.throws(
    () => acquireFolderLock(runDir, {
      workerId: "worker_01",
      paths: ["src/a"],
      now: () => 3500,
      leaseToken: "wrong-token",
    }),
    error => error.code === "LOCK_TOKEN_MISMATCH",
  );
});

test("acquireFolderLock writes a lock, rejects overlaps and treats non-overlaps as free", (t) => {
  const { runDir } = tempRun(t);
  const now = 1_000_000;
  const acquired = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["./src\\a//"],
    owner: "owner one",
    ttlMs: 10_000,
    now: () => now,
  });
  assert.deepEqual(acquired.expired, []);
  assert.equal(acquired.lock.workerId, "worker_01");
  assert.equal(acquired.lock.owner, "owner one");
  assert.deepEqual(acquired.lock.paths, ["src/a"]);
  assert.equal(acquired.lock.acquiredAt, now);
  assert.equal(acquired.lock.heartbeatAt, now);
  assert.equal(acquired.lock.ttlMs, 10_000);
  assert.equal(acquired.lock.expiresAt, now + 10_000);
  assert.equal(acquired.lock.expiresAtIso, new Date(now + 10_000).toISOString());

  assert.throws(
    () => acquireFolderLock(runDir, {
      workerId: "worker_02",
      paths: ["src/a/nested.js"],
      now: () => now,
    }),
    error => {
      assert.equal(error.code, "LOCK_CONFLICT");
      assert.equal(error.holder.workerId, "worker_01");
      assert.equal(error.holder.owner, "owner one");
      return true;
    },
  );

  const sibling = acquireFolderLock(runDir, {
    workerId: "worker_02",
    paths: ["src/ab"],
    now: () => now,
  });
  assert.equal(sibling.lock.workerId, "worker_02");
  assert.equal(readLocks(runDir, { now: () => now }).active.length, 2);
});

test("acquireFolderLock activates an unassigned worker slot and records its paths and owner", (t) => {
  const { runDir } = tempRun(t, {
    workers: {
      worker_01: { workerId: "worker_01", status: "pending", owner: "owner-a", paths: ["src/a"] },
      worker_02: { workerId: "worker_02", status: "unassigned", owner: "", paths: [] },
    },
  });
  const acquired = acquireFolderLock(runDir, {
    workerId: "worker_02",
    paths: ["./src\\b//"],
    owner: "owner-b",
    now: () => 4000,
  });
  assert.deepEqual(acquired.lock.paths, ["src/b"]);
  const runFile = path.join(runDir, "run.json");
  const run = JSON.parse(fs.readFileSync(runFile, "utf8"));
  assert.equal(run.workers.worker_02.status, "pending");
  assert.deepEqual(run.workers.worker_02.paths, ["src/b"]);
  assert.equal(run.workers.worker_02.owner, "owner-b");
  assert.equal(run.workers.worker_01.status, "pending");
  assert.equal(run.workers.worker_01.owner, "owner-a");
  assert.equal(run.updatedAt, 4000);

  acquireFolderLock(runDir, {
    workerId: "worker_02",
    paths: ["src/b", "src/c"],
    owner: "",
    now: () => 5000,
  });
  const renewed = JSON.parse(fs.readFileSync(runFile, "utf8"));
  assert.equal(renewed.workers.worker_02.status, "pending");
  assert.equal(renewed.workers.worker_02.owner, "owner-b");
  assert.deepEqual(renewed.workers.worker_02.paths, ["src/b", "src/c"]);
  assert.equal(renewed.updatedAt, 5000);
});

test("acquireFolderLock refuses a worker outside the initialized run without writing a lock", (t) => {
  const { runDir } = tempRun(t);
  const locksFile = path.join(runDir, "locks.json");
  assert.throws(
    () => acquireFolderLock(runDir, { workerId: "worker_03", paths: ["src/c"], now: () => 4000 }),
    (error) => error.code === "UNKNOWN_WORKER" && /worker_03/.test(error.message),
  );
  assert.equal(fs.existsSync(locksFile), false);
  assert.equal(fs.existsSync(path.join(runDir, "worker_03")), false);
  const clean = acquireFolderLock(runDir, { workerId: "worker_02", paths: ["src/b"], now: () => 4000 });
  assert.equal(clean.lock.workerId, "worker_02");
});

test("acquireFolderLock renews the same worker lock and preserves acquiredAt", (t) => {
  const { runDir } = tempRun(t);
  const first = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a"],
    ttlMs: DEFAULT_LOCK_TTL_MS,
    now: () => 5000,
  });
  const renewed = acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a", "src/b"],
    ttlMs: 8000,
    now: () => 9000,
  });
  assert.equal(renewed.lock.acquiredAt, first.lock.acquiredAt);
  assert.equal(renewed.lock.heartbeatAt, 9000);
  assert.equal(renewed.lock.expiresAt, 17000);
  assert.deepEqual(renewed.lock.paths, ["src/a", "src/b"]);
  assert.equal(renewed.lock.leaseToken, first.lock.leaseToken);
  const { active } = readLocks(runDir, { now: () => 9000 });
  assert.equal(active.length, 1);
  assert.equal(active[0].expiresAt, 17000);
});

test("expired locks are partitioned strictly after expiresAt and pruned before acquire", (t) => {
  const { runDir } = tempRun(t);
  acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a"],
    ttlMs: 10_000,
    now: () => 1000,
  });
  assert.equal(readLocks(runDir, { now: () => 11_000 }).active.length, 1);
  assert.equal(readLocks(runDir, { now: () => 11_000 }).expired.length, 0);
  assert.equal(readLocks(runDir, { now: () => 11_001 }).expired.length, 1);

  const stale = readLocks(runDir, { now: () => 11_001 }).expired[0];
  assert.equal(stale.workerId, "worker_01");
  const replaced = acquireFolderLock(runDir, {
    workerId: "worker_02",
    paths: ["src/a"],
    now: () => 11_001,
  });
  assert.equal(replaced.lock.workerId, "worker_02");
  assert.equal(replaced.expired.length, 1);
  assert.equal(replaced.expired[0].workerId, "worker_01");
  const remaining = readLocks(runDir, { now: () => 11_001 });
  assert.equal(remaining.active.length, 1);
  assert.equal(remaining.expired.length, 0);
});

test("pruneExpiredLocks drops only expired locks and persists the result", (t) => {
  const { runDir } = tempRun(t);
  acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"], ttlMs: 5000, now: () => 1000 });
  acquireFolderLock(runDir, { workerId: "worker_02", paths: ["src/b"], ttlMs: 50_000, now: () => 1000 });
  const pruned = pruneExpiredLocks(runDir, { now: () => 7000 });
  assert.deepEqual(pruned.expired.map(lock => lock.workerId), ["worker_01"]);
  assert.deepEqual(pruned.active.map(lock => lock.workerId), ["worker_02"]);
  const persisted = JSON.parse(fs.readFileSync(path.join(runDir, "locks.json"), "utf8"));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.locks.length, 1);
  assert.equal(persisted.locks[0].workerId, "worker_02");
});

test("heartbeatFolderLock extends expiry and rejects missing or expired locks", (t) => {
  const { runDir } = tempRun(t);
  acquireFolderLock(runDir, {
    workerId: "worker_01",
    paths: ["src/a"],
    ttlMs: 10_000,
    now: () => 1000,
  });
  const beat = heartbeatFolderLock(runDir, {
    workerId: "worker_01",
    ttlMs: 20_000,
    now: () => 8000,
  });
  assert.equal(beat.lock.acquiredAt, 1000);
  assert.equal(beat.lock.heartbeatAt, 8000);
  assert.equal(beat.lock.ttlMs, 20_000);
  assert.equal(beat.lock.expiresAt, 28_000);
  assert.deepEqual(beat.expired, []);

  assert.throws(
    () => heartbeatFolderLock(runDir, { workerId: "worker_01", ttlMs: 10_000, now: () => 28_001 }),
    error => error.code === "LOCK_NOT_FOUND",
  );
  assert.equal(readLocks(runDir, { now: () => 28_001 }).active.length, 0);
  assert.throws(
    () => heartbeatFolderLock(runDir, { workerId: "worker_02", now: () => 1000 }),
    error => error.code === "LOCK_NOT_FOUND",
  );
});

test("heartbeatFolderLock keeps the existing TTL when ttlMs is omitted", (t) => {
  const { runDir } = tempRun(t);
  acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"], ttlMs: 12_000, now: () => 1000 });
  const beat = heartbeatFolderLock(runDir, { workerId: "worker_01", now: () => 4000 });
  assert.equal(beat.lock.ttlMs, 12_000);
  assert.equal(beat.lock.expiresAt, 16_000);
});

test("releaseFolderLock removes the lock and reports expired locks", (t) => {
  const { runDir } = tempRun(t);
  acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"], ttlMs: 50_000, now: () => 1000 });
  acquireFolderLock(runDir, { workerId: "worker_02", paths: ["src/b"], ttlMs: 5000, now: () => 1000 });
  const released = releaseFolderLock(runDir, { workerId: "worker_01", now: () => 8000 });
  assert.equal(released.released, true);
  assert.deepEqual(released.active.map(lock => lock.workerId), []);
  assert.deepEqual(released.expired.map(lock => lock.workerId), ["worker_02"]);
  const again = releaseFolderLock(runDir, { workerId: "worker_01", now: () => 8000 });
  assert.equal(again.released, false);
  assert.equal(readLocks(runDir, { now: () => 8000 }).active.length, 0);
});

test("lock validation refuses bad worker ids, paths and TTL bounds", (t) => {
  const { runDir } = tempRun(t);
  assert.throws(
    () => acquireFolderLock(runDir, { workerId: "../bad", paths: ["src/a"] }),
    error => error.code === "INVALID_WORKER_ID",
  );
  assert.throws(
    () => acquireFolderLock(runDir, { workerId: "worker_01", paths: [] }),
    error => error.code === "INVALID_PATHS",
  );
  assert.throws(
    () => acquireFolderLock(runDir, { workerId: "worker_01", paths: ["../secret"] }),
    error => error.code === "INVALID_PATH",
  );
  for (const ttlMs of [MIN_LOCK_TTL_MS - 1, MAX_LOCK_TTL_MS + 1, Number.NaN, "10000"]) {
    assert.throws(
      () => acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"], ttlMs }),
      error => error.code === "INVALID_TTL",
    );
  }
  acquireFolderLock(runDir, { workerId: "worker_01", paths: ["src/a"], ttlMs: MIN_LOCK_TTL_MS, now: () => 1 });
  heartbeatFolderLock(runDir, { workerId: "worker_01", ttlMs: MAX_LOCK_TTL_MS, now: () => 2 });
});

test("atomicWriteJson leaves no temporary files behind", (t) => {
  const { root } = tempRun(t);
  const target = path.join(root, "nested", "state.json");
  atomicWriteJson(target, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { ok: true });
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["state.json"]);
});
