import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beginCheckpoint } from "./checkpoints.js";
import { createHistory } from "./store.js";
import { historyPaths, saveHistorySettings } from "./settings.js";

function tempState(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "agent-hub-history-store-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}

function makeRun(overrides = {}) {
  const id = overrides.id ?? randomUUID();
  return {
    v: 1, id, parent: null, panel: null, at: "2026-12-23T10:00:00.000Z", ms: 5, caller: "claude",
    agent: "codex", model: null, effort: null, role: null, readOnly: false, alibaba: false, provider: null,
    profile: null, skills: [], timeoutSec: 60, folder: "C:\\work\\proj", prompt: "hi", status: "done",
    answer: "ok", error: null, handoff: null, steps: [], checkpoint: null, ...overrides, id,
  };
}

function addBlob(stateDir, hash, content, ageMs = 0) {
  const file = join(historyPaths(stateDir).blobs, hash.slice(0, 2), hash);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    utimesSync(file, when, when);
  }
  return file;
}

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const hashC = "c".repeat(64);

test("saveRun, readRun by id or unique prefix, listRuns filters and sorts", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const older = makeRun({ at: "2026-12-22T10:00:00.000Z", agent: "codex", folder: "/work/one", status: "done" });
  const newer = makeRun({ at: "2026-12-23T10:00:00.000Z", agent: "claude", folder: "/work/two", status: "failed" });
  await history.saveRun(older);
  await history.saveRun(newer);
  assert.deepEqual(history.readRun(older.id), older);
  assert.deepEqual(history.readRun(older.id.slice(0, 4)), older);
  assert.equal(history.readRun("fffffff1"), undefined);
  assert.throws(() => history.readRun("abc"), /Invalid run id/);
  assert.throws(() => history.readRun("../escape"), /Invalid run id/);
  assert.throws(() => history.readRun(`${older.id}\0`), /Invalid run id/);
  const all = history.listRuns();
  assert.deepEqual(all.map((run) => run.id), [newer.id, older.id]);
  assert.deepEqual(history.listRuns({ agent: "claude" }).map((run) => run.id), [newer.id]);
  assert.deepEqual(history.listRuns({ status: "done" }).map((run) => run.id), [older.id]);
  assert.deepEqual(history.listRuns({ folder: "/WORK/TWO" }).map((run) => run.id), process.platform === "win32" ? [newer.id] : []);
  assert.deepEqual(history.listRuns({ folder: "/work/one" }).map((run) => run.id), [older.id]);
  assert.equal(history.listRuns({ limit: 1 }).length, 1);
  assert.deepEqual(history.listRuns({ limit: 0 }), []);
  const usage = await history.usage();
  assert.equal(usage.runs, 2);
  assert.ok(usage.runBytes > 0);
  assert.equal(await history.removeRun(newer.id.slice(0, 6)), true);
  assert.equal(history.readRun(newer.id), undefined);
  assert.equal(await history.removeRun(newer.id), false);
});

test("an ambiguous prefix and an invalid id are rejected without touching files", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const one = makeRun({ id: "aaaaaaaa-1111-4111-8111-111111111111" });
  const two = makeRun({ id: "aaaaaaaa-2222-4222-8222-222222222222" });
  await history.saveRun(one);
  await history.saveRun(two);
  assert.throws(() => history.readRun("aaaa"), /matches more than one/);
  await assert.rejects(() => history.saveRun(makeRun({ id: "not-a-uuid" })), /UUID/);
  const files = readdirSync(historyPaths(stateDir).runs);
  assert.equal(files.length, 2);
});

test("a damaged run file is skipped by listRuns and readRun", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const good = makeRun();
  await history.saveRun(good);
  const runsDir = historyPaths(stateDir).runs;
  writeFileSync(join(runsDir, "11111111-1111-4111-8111-111111111111.json"), "{ broken", "utf8");
  writeFileSync(join(runsDir, "22222222-2222-4222-8222-222222222222.json"), JSON.stringify({ v: 1, id: "wrong" }), "utf8");
  assert.deepEqual(history.listRuns().map((run) => run.id), [good.id]);
  assert.equal(history.readRun("11111111-1111-4111-8111-111111111111"), undefined);
  assert.equal(history.readRun("22222222-2222-4222-8222-222222222222"), undefined);
  const summary = await history.prune();
  assert.equal(summary.removedRuns, 0);
  assert.equal(history.readRun(good.id).id, good.id);
  assert.equal(await history.removeAll(), 3, "removeAll also clears damaged run files");
  assert.equal(history.listRuns().length, 0);
});

test("prune keeps maxRuns and deletes the oldest runs", async (t) => {
  const stateDir = tempState(t);
  saveHistorySettings(stateDir, { maxRuns: 2, maxMegabytes: 500 });
  const history = createHistory({ stateDir });
  const runs = [];
  for (let i = 0; i < 5; i += 1) {
    const run = makeRun({ at: new Date(Date.UTC(2026, 11, 20 + i)).toISOString() });
    runs.push(run);
    await history.saveRun(run);
  }
  const summary = await history.prune();
  assert.equal(summary.removedRuns, 3);
  assert.deepEqual(history.listRuns().map((run) => run.id).sort(), [runs[3].id, runs[4].id].sort());
});

test("prune removes cache entries of folders that no stored run uses", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const folderA = join(stateDir, "proj-a");
  const folderB = join(stateDir, "proj-b");
  mkdirSync(folderA);
  mkdirSync(folderB);
  writeFileSync(join(folderA, "a.txt"), "a", "utf8");
  writeFileSync(join(folderB, "b.txt"), "b", "utf8");
  beginCheckpoint({ stateDir, folder: folderA });
  beginCheckpoint({ stateDir, folder: folderB });
  const cacheDir = historyPaths(stateDir).cache;
  assert.equal(readdirSync(cacheDir).length, 2);
  const runA = makeRun({ folder: folderA, checkpoint: { state: "ready", files: [], notCovered: [], reason: null } });
  const runB = makeRun({ folder: folderB, checkpoint: { state: "ready", files: [], notCovered: [], reason: null } });
  await history.saveRun(runA);
  await history.saveRun(runB);
  await history.prune();
  assert.equal(readdirSync(cacheDir).length, 2, "folders of stored runs keep their cache");
  await history.removeRun(runB.id);
  await history.prune();
  const names = readdirSync(cacheDir);
  assert.equal(names.length, 1);
  const saved = JSON.parse(readFileSync(join(cacheDir, names[0]), "utf8"));
  assert.match(saved.folder, /proj-a$/);
});

test("removeAll deletes the cache folder as well as the run files", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const folder = join(stateDir, "proj");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.txt"), "a", "utf8");
  beginCheckpoint({ stateDir, folder });
  const cacheDir = historyPaths(stateDir).cache;
  assert.equal(readdirSync(cacheDir).length, 1);
  await history.saveRun(makeRun({ folder }));
  assert.equal(await history.removeAll(), 1);
  assert.equal(existsSync(cacheDir), false);
  assert.equal(history.listRuns().length, 0);
});

test("prune never removes a blob that a remaining run needs, and only removes old unused blobs", async (t) => {
  const stateDir = tempState(t);
  saveHistorySettings(stateDir, { maxRuns: 10, maxMegabytes: 500 });
  const history = createHistory({ stateDir });
  const kept = makeRun({
    at: "2026-12-23T10:00:00.000Z",
    checkpoint: { state: "ready", files: [{ path: "a.txt", kind: "changed", before: hashA, after: hashB }], notCovered: [], reason: null },
  });
  const old = makeRun({
    at: "2026-12-20T10:00:00.000Z",
    checkpoint: { state: "ready", files: [{ path: "c.txt", kind: "added", before: null, after: hashC }], notCovered: [], reason: null },
  });
  await history.saveRun(kept);
  await history.saveRun(old);
  const hour = 60 * 60 * 1000;
  const blobA = addBlob(stateDir, hashA, "old content", 3 * hour);
  const blobB = addBlob(stateDir, hashB, "new content", 3 * hour);
  const blobC = addBlob(stateDir, hashC, "orphan content", 3 * hour);
  const summary = await history.prune();
  assert.equal(summary.removedRuns, 0);
  assert.equal(summary.removedBlobs, 0);
  assert.equal(existsSync(blobA), true, "blob of a remaining run must stay");
  assert.equal(existsSync(blobB), true, "blob of a remaining run must stay");
  assert.equal(existsSync(blobC), true, "blob still needed by the old run must stay");
  await history.removeRun(old.id);
  const freshOrphan = addBlob(stateDir, "d".repeat(64), "fresh orphan", 0);
  const second = await history.prune();
  assert.equal(existsSync(blobC), false, "removed now that no run uses it and it is old");
  assert.equal(second.removedBlobs, 1);
  assert.equal(existsSync(freshOrphan), true, "a recent blob may belong to a running call");
  assert.equal(existsSync(blobA), true);
});

test("prune maxMegabytes deletes oldest runs until under the budget", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const pad = "x".repeat(180 * 1024);
  const runs = [];
  for (let i = 0; i < 4; i += 1) {
    const run = makeRun({ at: new Date(Date.UTC(2026, 11, 20 + i)).toISOString(), answer: pad });
    runs.push(run);
    await history.saveRun(run);
  }
  saveHistorySettings(stateDir, { maxRuns: 100, maxMegabytes: 0.5 });
  const summary = await history.prune();
  assert.ok(summary.removedRuns >= 2, `expected oldest runs removed, got ${summary.removedRuns}`);
  assert.ok((await history.usage()).totalBytes <= 0.5 * 1024 * 1024 || history.listRuns().length === 0);
  assert.equal(history.readRun(runs[3].id) !== undefined, true, "newest run stays while older ones exist");
});

test("two stores saving in parallel never collide on the mutex or lose runs", async (t) => {
  const stateDir = tempState(t);
  const one = createHistory({ stateDir });
  const two = createHistory({ stateDir });
  const runs = Array.from({ length: 16 }, () => makeRun());
  const results = await Promise.all(runs.map((run, index) => (index % 2 ? one : two).saveRun(run)));
  assert.equal(results.length, 16);
  assert.equal(one.listRuns({ limit: 100 }).length, 16);
  for (const run of runs) {
    const file = join(historyPaths(stateDir).runs, `${run.id}.json`);
    assert.ok(statSync(file).size > 0);
  }
});

const MiB = 1024 * 1024;

test("a project larger than the budget costs old runs, never the newest one", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  const day = 24 * 3600000;
  const change = (hash) => ({ state: "ready", files: [{ path: "a", kind: "deleted", before: hash, after: null }], notCovered: [], reason: null });
  addBlob(stateDir, hashA, "a".repeat(MiB), day);
  addBlob(stateDir, hashB, "b".repeat(MiB), day);
  addBlob(stateDir, hashC, "c".repeat(3 * MiB), day); // belongs to no run, so it is no reason to remove one
  const old = makeRun({ at: "2026-12-20T10:00:00.000Z", checkpoint: change(hashA) });
  const newest = makeRun({ at: "2026-12-21T10:00:00.000Z", checkpoint: change(hashB) });
  await history.saveRun(old);
  await history.saveRun(newest);

  saveHistorySettings(stateDir, { maxRuns: 100, maxMegabytes: 2.5 });
  assert.deepEqual(await history.prune(), { removedRuns: 0, removedBlobs: 1, keptCopies: 0 });
  saveHistorySettings(stateDir, { maxRuns: 100, maxMegabytes: 1.5 });
  assert.deepEqual(await history.prune(), { removedRuns: 1, removedBlobs: 1, keptCopies: 0 });
  assert.equal(history.readRun(old.id), undefined);
  saveHistorySettings(stateDir, { maxRuns: 100, maxMegabytes: 0.5 });
  assert.deepEqual(await history.prune(), { removedRuns: 0, removedBlobs: 0, keptCopies: 0 });
  assert.equal(history.readRun(newest.id).id, newest.id);
});

test("copies outlive the longest allowed call", async (t) => {
  const stateDir = tempState(t);
  const file = addBlob(stateDir, hashA, "still needed", 5400 * 1000 + 60000);
  await createHistory({ stateDir }).prune();
  assert.equal(existsSync(file), true);
});

test("cleaning up a full history leaves the hub's mutex to others and lets this process work", async (t) => {
  const stateDir = tempState(t);
  const history = createHistory({ stateDir });
  for (let index = 0; index < 300; index += 1) {
    const hash = createHash("sha256").update(String(index)).digest("hex");
    addBlob(stateDir, hash, "copy", 3 * 60 * 60 * 1000);
    if (index < 5) await history.saveRun(makeRun({ at: `2026-12-0${index + 1}T10:00:00.000Z` }));
  }
  saveHistorySettings(stateDir, { maxRuns: 2 });
  const mutex = join(historyPaths(stateDir).locks, "hub.mutex");
  let turns = 0;
  let held = 0;
  let done = false;
  const pruning = history.prune().finally(() => { done = true; });
  while (!done) {
    await new Promise(setImmediate);
    turns += 1;
    if (existsSync(mutex)) held += 1;
  }
  assert.deepEqual(await pruning, { removedRuns: 3, removedBlobs: 300, keptCopies: 0 });
  assert.ok(turns >= 5, `other work got ${turns} turns`);
  assert.ok(held <= 2, `the mutex was held in ${held} of ${turns} turns`);
});

test("after a call the history is only looked through now and then, or when it is well over the limit", async (t) => {
  const stateDir = tempState(t);
  let clock = Date.parse("2026-12-23T10:00:00.000Z");
  const history = createHistory({ stateDir, now: () => clock });
  saveHistorySettings(stateDir, { maxRuns: 20 });
  const add = async (count) => { for (let index = 0; index < count; index += 1) await history.saveRun(makeRun()); };
  await add(1);
  assert.deepEqual(await history.pruneIfDue(), { removedRuns: 0, removedBlobs: 0, keptCopies: 0 }, "the first time");
  await add(21);
  clock += 60_000;
  assert.equal(await history.pruneIfDue(), undefined, "two over the limit can wait");
  await add(1);
  assert.deepEqual(await history.pruneIfDue(), { removedRuns: 3, removedBlobs: 0, keptCopies: 0 }, "a tenth over the limit");
  clock += 11 * 60_000;
  assert.deepEqual(await history.pruneIfDue(), { removedRuns: 0, removedBlobs: 0, keptCopies: 0 }, "ten minutes later");
});
