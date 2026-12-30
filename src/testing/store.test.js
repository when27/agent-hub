import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareFailure } from "./service.js";
import { createStore, RECORD_MAX_AGE_MS } from "./store.js";

const ID_PATTERN = /^(?:plan|run)_[0-9a-f]{12}$/;
const notKnown = (id, kind) => `"${id}" is not known in this project. IDs last 24 hours and work only in the folder they were made in. ` +
  (kind === "plan" ? "Call affected_tests again." : "Call run_tests again.");

function makeTemp(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-testing-store-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
}

function makeState(t) {
  const base = makeTemp(t), stateDir = path.join(base, "state"), root = path.join(base, "project");
  fs.mkdirSync(root, { recursive: true });
  return { base, stateDir, root };
}

const recordPath = (stateDir, key, id) => path.join(stateDir, "run", "testing", key, `${id}.json`);
function messageOf(run) {
  try { run(); } catch (error) { return error.message; }
  return undefined;
}

test("save writes a record that read returns, with different plan and run IDs", (t) => {
  const { stateDir, root } = makeState(t);
  const now = 1_700_000_000_000;
  const store = createStore({ stateDir, root, now: () => now });
  const plan = store.save("plan", { status: "ready", targets: [{ path: "a.test.js" }] });
  assert.match(plan.id, ID_PATTERN);
  assert.equal(plan.createdAt, now);
  assert.deepEqual(store.read("plan", plan.id), plan);
  const second = store.save("plan", { status: "ready", targets: [] });
  const run = store.save("run", { status: "passed", failures: [] });
  assert.notEqual(second.id, plan.id);
  assert.notEqual(run.id, second.id);
  assert.match(run.id, /^run_[0-9a-f]{12}$/);
  assert.deepEqual(store.read("plan", second.id), second);
  assert.deepEqual(store.read("run", run.id), run);
});
test("a record ID is unknown in another project folder", (t) => {
  const folder = makeTemp(t), stateDir = path.join(folder, "state");
  const first = path.join(folder, "first"), second = path.join(folder, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const now = 1_700_000_000_000;
  const storeA = createStore({ stateDir, root: first, now: () => now });
  const storeB = createStore({ stateDir, root: second, now: () => now });
  assert.notEqual(storeA.key, storeB.key);
  const saved = storeA.save("plan", { status: "ready" });
  assert.deepEqual(storeA.read("plan", saved.id), saved);
  assert.equal(messageOf(() => storeB.read("plan", saved.id)), notKnown(saved.id, "plan"));
});
test("a record older than 24 hours is refused and the next save removes its file", (t) => {
  const { stateDir, root } = makeState(t);
  const start = Date.now();
  let now = start;
  const store = createStore({ stateDir, root, now: () => now });
  const old = store.save("plan", { old: true });
  const oldFile = recordPath(stateDir, store.key, old.id);
  now = start + RECORD_MAX_AGE_MS + 1;
  assert.equal(messageOf(() => store.read("plan", old.id)), notKnown(old.id, "plan"));
  now = start;
  const oldTime = new Date(start - RECORD_MAX_AGE_MS - 1_000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const fresh = store.save("plan", { fresh: true });
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(recordPath(stateDir, store.key, fresh.id)), true);
  assert.deepEqual(store.read("plan", fresh.id), fresh);
});
test("the oldest records are removed first when the total exceeds maxTotalBytes", (t) => {
  const { stateDir, root } = makeState(t);
  const now = Date.now();
  const seeder = createStore({ stateDir, root, now: () => now });
  const payload = { data: "x".repeat(200) };
  const saved = [1, 2, 3].map(() => seeder.save("run", payload));
  const files = saved.map((record) => recordPath(stateDir, seeder.key, record.id));
  const size = fs.statSync(files[0]).size;
  [3_000, 2_000, 1_000].forEach((age, index) => fs.utimesSync(files[index], new Date(now - age), new Date(now - age)));
  const store = createStore({ stateDir, root, now: () => now, maxTotalBytes: size * 2 });
  const newest = store.save("run", payload);
  assert.ok(fs.existsSync(recordPath(stateDir, store.key, newest.id)));
  assert.equal(fs.existsSync(files[2]), true, "newest seed stays");
  assert.equal(fs.existsSync(files[1]), false, "older record is removed");
  assert.equal(fs.existsSync(files[0]), false, "oldest record is removed");
});
test("malformed IDs and another kind are refused before any file is read", (t) => {
  const { stateDir, root } = makeState(t);
  const store = createStore({ stateDir, root, now: () => 1_700_000_000_000 });
  const plan = store.save("plan", { status: "ready" });
  const run = store.save("run", { status: "failed" });
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...args) => { reads += 1; return original(...args); };
  t.after(() => { fs.readFileSync = original; });
  assert.deepEqual(store.read("plan", plan.id), plan);
  assert.equal(reads, 1, "the valid read uses the wrapped reader");
  reads = 0;
  const invalid = ["", "..", "../plan_0123456789ab", "plan_0123456789ab/../x", "plan_0123456789ab.json",
    "plan_0123456789a", "plan_0123456789abc", "plan_0123456789ag", "plan_0123456789ab\n",
    "constructor", "__proto__", "toString", "hasOwnProperty", "plan_constructor"];
  for (const id of invalid) assert.equal(messageOf(() => store.read("plan", id)), notKnown(id, "plan"), id);
  assert.equal(messageOf(() => store.read("plan", run.id)), notKnown(run.id, "plan"), "run ID is another kind");
  assert.equal(messageOf(() => store.read("run", plan.id)), notKnown(plan.id, "run"), "plan ID is another kind");
  assert.equal(reads, 0, "none of the refused IDs read a file");
  const missing = "plan_000000000000";
  assert.equal(messageOf(() => store.read("plan", missing)), notKnown(missing, "plan"));
  assert.equal(reads, 1, "a valid ID that is missing checks its record path");
});
test("a damaged JSON record gives the same clear error and next call", (t) => {
  const { stateDir, root } = makeState(t);
  const store = createStore({ stateDir, root, now: () => 1_700_000_000_000 });
  const plan = store.save("plan", { status: "ready" }), run = store.save("run", { status: "failed" });
  fs.writeFileSync(recordPath(stateDir, store.key, plan.id), "{ broken");
  fs.writeFileSync(recordPath(stateDir, store.key, run.id), "null");
  assert.equal(messageOf(() => store.read("plan", plan.id)), notKnown(plan.id, "plan"));
  assert.equal(messageOf(() => store.read("run", run.id)), notKnown(run.id, "run"));
});
test("prune keeps non-records, other folders and links while removing an old record", (t) => {
  const { stateDir, root } = makeState(t);
  const now = Date.now();
  const store = createStore({ stateDir, root, now: () => now });
  const base = path.join(stateDir, "run", "testing"), projectFolder = path.join(base, store.key);
  const old = store.save("plan", { status: "ready" });
  const oldFile = recordPath(stateDir, store.key, old.id);
  const oldTime = new Date(now - RECORD_MAX_AGE_MS - 60_000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const nonRecord = path.join(projectFolder, "notes.txt"), wrongName = path.join(projectFolder, "plan_1234.json");
  fs.writeFileSync(nonRecord, "keep"); fs.writeFileSync(wrongName, "keep");
  fs.utimesSync(nonRecord, oldTime, oldTime); fs.utimesSync(wrongName, oldTime, oldTime);
  const nested = path.join(projectFolder, "plan_0123456789ab.json");
  const nestedFile = path.join(nested, "notes.txt");
  fs.mkdirSync(nested); fs.writeFileSync(nestedFile, "keep");
  const otherFolder = path.join(base, "other-folder");
  const otherRecord = path.join(otherFolder, "plan_0123456789ab.json");
  fs.mkdirSync(otherFolder); fs.writeFileSync(otherRecord, "keep");
  const linkTarget = path.join(stateDir, "outside-target");
  const link = path.join(projectFolder, "run_0123456789ab.json");
  fs.mkdirSync(linkTarget); fs.symlinkSync(linkTarget, link, process.platform === "win32" ? "junction" : "dir");
  const fresh = store.save("plan", { status: "ready" });
  assert.equal(fs.existsSync(oldFile), false, "old record removed");
  assert.equal(fs.existsSync(recordPath(stateDir, store.key, fresh.id)), true, "new record kept");
  for (const kept of [nonRecord, wrongName, nestedFile, otherRecord, link]) assert.equal(fs.existsSync(kept), true, kept);
});
test("a record larger than the whole budget stays usable until something newer needs the room", (t) => {
  const { stateDir, root } = makeState(t);
  const store = createStore({ stateDir, root, maxTotalBytes: 2000 });
  const large = store.save("run", { text: "x".repeat(5000) });
  assert.equal(store.read("run", large.id).text.length, 5000);
  const earlier = new Date(Date.now() - 30_000);
  fs.utimesSync(recordPath(stateDir, store.key, large.id), earlier, earlier);
  const next = store.save("plan", { status: "ready" });
  assert.equal(store.read("plan", next.id).status, "ready");
  assert.throws(() => store.read("run", large.id), /not known/);
});
test("compareFailure says same_failure when only temporary paths, addresses and durations differ", () => {
  const original = { test: "adds", path: "src/add.test.js", kind: "test",
    message: "Expected 3, got 4 at C:\\Users\\ap\\AppData\\Local\\Temp\\run-a\\add.test.js:4 (addr 0x1a2B) after 12 ms" };
  const run = { status: "failed", failures: [{ test: "adds", path: "src/add.test.js", kind: "test",
    message: "Expected 3, got 4 at /private/var/folders/x/T/run-b/add.test.js:4 (addr 0x9f) after 3.5 ms" }] };
  assert.equal(compareFailure(original, run), "same_failure");
});
test("compareFailure treats a /tmp path as a temporary path", () => {
  const original = { test: "adds", path: "src/add.test.js", kind: "test", message: "cannot open /tmp/agent-hub-a/add.test.js" };
  const run = { status: "failed", failures: [{ test: "adds", path: "src/add.test.js", kind: "test", message: "cannot open /tmp/agent-hub-b/add.test.js" }] };
  assert.equal(compareFailure(original, run), "same_failure");
});
test("compareFailure says different_failure for the same test failing differently", () => {
  const original = { test: "adds", path: "src/add.test.js", kind: "test", message: "Expected 3, got 4" };
  const changedMessage = { status: "failed", failures: [
    { test: "adds", path: "src/add.test.js", kind: "test", message: "Expected 3, got 5" },
    { test: "other", path: "src/add.test.js", kind: "test", message: "boom" }] };
  assert.equal(compareFailure(original, changedMessage), "different_failure");
  const changedKind = { status: "failed", failures: [{ test: "adds", path: "src/add.test.js", kind: "setup", message: "Expected 3, got 4" }] };
  assert.equal(compareFailure(original, changedKind), "different_failure", "kind is part of the signature");
});
test("compareFailure says did_not_recur for a pass or another test, and unclear when unfinished", () => {
  const original = { test: "adds", path: "src/add.test.js", kind: "test", message: "Expected 3, got 4" };
  const parts = [{ watchedRan: true }];
  assert.equal(compareFailure(original, { status: "passed", failures: [], parts }), "did_not_recur");
  const otherTest = { status: "failed", failures: [{ test: "subtracts", path: "src/add.test.js", kind: "test", message: "boom" }], parts };
  assert.equal(compareFailure(original, otherTest), "did_not_recur");
  const otherPath = { status: "failed", failures: [{ test: "adds", path: "src/other.test.js", kind: "test", message: "Expected 3, got 4" }], parts };
  assert.equal(compareFailure(original, otherPath), "did_not_recur");
  for (const status of ["timeout", "error", "incomplete"]) assert.equal(compareFailure(original, { status, failures: [], parts }), "unclear", status);
  assert.equal(compareFailure(original, { status: "passed", failures: [], parts: [{}] }), "unclear", "the test itself did not run");
  const unloadable = { ...original, test: original.path, kind: "file" };
  assert.equal(compareFailure(unloadable, { status: "passed", failures: [], parts: [{}] }), "did_not_recur", "the file loads again");
});
