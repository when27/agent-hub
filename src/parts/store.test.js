import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  YOUR_CHANGES, applyEvent, holdRun, listRuns, needLandable, needMergeable, newRun, newRunFolder, partsRoot, readRun, removeEmptyParent,
  requirePartNames, runPaths, writeRun,
} from "./store.js";

const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-parts-store-")));
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 5 }));

const version = (name) => ({ commit: `${name}-commit`, tree: `${name}-tree` });
const hasCode = (code) => (error) => { assert.equal(error.code, code, error.stack); return true; };

function openRun() {
  const run = newRun({ id: "r", owner: "me", project: "/p", subfolder: "", branch: "refs/heads/main", hasFileModes: false, parts: ["api", "login"], createdAt: "now" });
  return applyEvent(run, { type: "started", version: version("start") });
}

function play(run, ...events) {
  return events.reduce(applyEvent, run);
}

const merging = (part) => ({ type: "merging", part });
const merged = (part, id = "m1") => ({ type: "merged", candidate: { id, part, merge: version("merge"), theirs: version(part), conflicts: [] } });
const saved = (id = "m1", name = "tested") => ({ type: "saved", id, version: version(name) });
const confirmed = (id = "m1", name = "tested") => ({ type: "confirmed", id, tree: `${name}-tree`, commands: [] });

test("a part goes from working to merged, and the tested version becomes the next start", () => {
  let run = play(openRun(), merging("api"));
  assert.deepEqual(run.action, { kind: "merging", part: "api" });
  run = play(run, merged("api"), saved(), confirmed());
  assert.deepEqual(run.accepted, version("tested"));
  assert.equal(run.parts.api.state, "merged");
  assert.equal(run.candidate, null);
  assert.equal(run.action, null);
  assert.deepEqual(run.settled, [{ id: "m1", part: "api", outcome: "confirmed", tree: "tested-tree", commands: [] }]);
  assert.throws(() => needMergeable(run, "api"), hasCode("part_settled"));
  assert.throws(() => needLandable(run), hasCode("not_ready"));
  needLandable(play(run, { type: "dropped", part: "login", reason: "" }));
});

test("only one merge waits at a time, and only it can be decided", () => {
  const run = play(openRun(), merging("api"), merged("api"));
  assert.throws(() => applyEvent(run, merging("login")), hasCode("candidate_open"));
  assert.throws(() => applyEvent(run, saved("m2")), hasCode("other_candidate"));
  assert.throws(() => applyEvent(run, confirmed("m1")), hasCode("other_version"), "nothing was saved yet");
  assert.throws(() => applyEvent(play(run, saved()), confirmed("m1", "older")), hasCode("other_version"));
  assert.throws(() => applyEvent(play(run, saved(), { ...saved(), version: null }), confirmed()), hasCode("other_version"), "the test is void");
  assert.throws(() => applyEvent(run, { type: "dropped", part: "api" }), hasCode("candidate_open"));
  assert.throws(() => applyEvent(run, { type: "landing", landing: {} }), hasCode("candidate_open"));
});

test("a rejected part goes back with its reason and the number of rounds", () => {
  const rejecting = (id) => ({ type: "rejecting", id, reason: "two tests fail", tree: "t" });
  let run = play(openRun(), merging("api"), merged("api"), saved(), rejecting("m1"));
  assert.equal(run.candidate.id, "m1", "until `merged` is clean again the merge is not settled");
  run = play(run, { type: "rejected" });
  assert.deepEqual(run.accepted, version("start"));
  assert.deepEqual([run.parts.api.state, run.parts.api.rounds, run.parts.api.reason], ["sent back", 1, "two tests fail"]);
  run = play(run, merging("api"), merged("api", "m2"), rejecting("m2"), { type: "rejected" });
  assert.equal(run.parts.api.rounds, 2);
  assert.throws(() => applyEvent(run, { type: "rejected" }), hasCode("no_candidate"));
  assert.throws(() => applyEvent(run, rejecting("m2")), hasCode("no_candidate"));
});

test("the user's own changes are no part of their own", () => {
  const run = play(openRun(), merging("api"), merged("api"), saved(), confirmed(), merging(YOUR_CHANGES), merged(YOUR_CHANGES, "m2"), saved("m2"), confirmed("m2"));
  assert.deepEqual(Object.keys(run.parts), ["api", "login"]);
  assert.deepEqual(run.yours, version(YOUR_CHANGES), "later changes are compared with these");
  const other = play(openRun(), merging(YOUR_CHANGES), merged(YOUR_CHANGES), { type: "rejecting", id: "m1", reason: "x" }, { type: "rejected" });
  assert.deepEqual(Object.keys(other.parts), ["api", "login"]);
  assert.deepEqual(other.yours, version("start"));
});

test("landing closes a run, and taking it back opens it again", () => {
  const ready = play(openRun(), merging("api"), merged("api"), saved(), confirmed(), { type: "dropped", part: "login", reason: "" });
  assert.throws(() => applyEvent(ready, { type: "landed" }), hasCode("not_ready"));
  assert.throws(() => applyEvent(ready, { type: "takenBack" }), hasCode("not_landed"));
  const landing = play(ready, { type: "landing", landing: { id: "x" } });
  for (const event of [merging("api"), saved(), { type: "dropped", part: "login" }, { type: "landing", landing: {} }]) {
    assert.throws(() => applyEvent(landing, event), hasCode("landing"), event.type);
  }
  const landed = play(landing, { type: "landed" });
  assert.throws(() => applyEvent(landed, merging("api")), hasCode("landed"));
  for (const run of [landing, landed]) {
    const open = play(run, { type: "takenBack" });
    assert.deepEqual([open.state, open.landing], ["open", null]);
    needLandable(open);
  }
});

test("a run whose parts were all dropped has nothing to land, and a merged part cannot be dropped", () => {
  const drop = (part) => ({ type: "dropped", part, reason: "" });
  assert.throws(() => needLandable(play(openRun(), drop("api"), drop("login"))), hasCode("not_ready"));
  assert.throws(() => applyEvent(openRun(), drop("other")), hasCode("no_part"));
  assert.throws(() => applyEvent(openRun(), drop("constructor")), hasCode("no_part"));
  assert.throws(() => needMergeable(openRun(), "constructor"), hasCode("no_part"));
  assert.throws(() => applyEvent(play(openRun(), merging("api"), merged("api"), saved(), confirmed()), drop("api")), hasCode("part_settled"));
  assert.throws(() => needMergeable(play(openRun(), drop("api")), "api"), hasCode("part_settled"));
});

test("an event never changes the state it was given", () => {
  const run = openRun();
  const before = structuredClone(run);
  play(run, merging("api"), merged("api"), saved(), confirmed(), { type: "dropped", part: "login" }, { type: "landing", landing: {} }, { type: "landed" });
  assert.deepEqual(run, before);
});

test("a run that was never set up, or is being deleted, takes no steps", () => {
  const starting = newRun({ id: "r", owner: "me", project: "/p", parts: ["a"] });
  assert.throws(() => needMergeable(starting, "a"), hasCode("not_started"));
  assert.throws(() => needMergeable(applyEvent(openRun(), { type: "ending" }), "api"), hasCode("ending"));
  assert.throws(() => applyEvent(openRun(), { type: "started", version: version("x") }), hasCode("started"));
});

test("part names are safe as folder names on every system", () => {
  requirePartNames(["api", "login-2", "a".repeat(31)]);
  const bad = ["", "A", "a b", "../x", "a/b", "-a", "a.b", "ä", "a".repeat(32), "merged", "start", "your-changes", "con", "nul", "com1", "lpt9", 3, null];
  for (const name of bad) assert.throws(() => requirePartNames([name]), hasCode("names"), String(name));
  for (const list of [undefined, "api", [], ["a", "a"], Array.from({ length: 13 }, (_, index) => `p${index}`)]) {
    assert.throws(() => requirePartNames(list), hasCode("names"), JSON.stringify(list));
  }
});

test("the state is saved whole or not at all", async (t) => {
  const runDir = path.join(fs.mkdtempSync(path.join(ownTemp, "case-")), "run");
  fs.mkdirSync(runPaths(runDir).state, { recursive: true });
  const run = openRun();
  writeRun(runDir, run);
  assert.deepEqual(readRun(runDir), run);
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("disk"), { code: "EIO" }); });
  assert.throws(() => writeRun(runDir, { ...run, state: "landed" }), /disk/);
  t.mock.restoreAll();
  assert.deepEqual(readRun(runDir), run);
  assert.deepEqual(fs.readdirSync(runPaths(runDir).state), ["run.json"]);
  for (const text of ["", "{", "[]", "null", "{\"v\":2}", JSON.stringify({ ...run, v: 2 }), JSON.stringify({ ...run, parts: [] }), JSON.stringify({ ...run, owner: 1 })]) {
    fs.writeFileSync(runPaths(runDir).file, text);
    assert.throws(() => readRun(runDir), hasCode("unreadable_run"), text.slice(0, 20));
  }
  fs.truncateSync(runPaths(runDir).file, 9 * 1024 * 1024);
  assert.throws(() => readRun(runDir), hasCode("unreadable_run"));
  fs.rmSync(runPaths(runDir).file);
  assert.throws(() => readRun(runDir), hasCode("no_run"));
});

test("two steps of one run never overlap, and one of another run is not held up", async () => {
  const [one, two] = ["one", "two"].map((name) => path.join(ownTemp, "hold", name));
  for (const runDir of [one, two]) fs.mkdirSync(runPaths(runDir).state, { recursive: true });
  let finish;
  const first = holdRun(one, () => new Promise((resolve) => { finish = resolve; }));
  while (!finish) await new Promise((resolve) => { setImmediate(resolve); });
  await assert.rejects(holdRun(one, () => "second"), hasCode("busy"));
  assert.equal(await holdRun(two, () => "other run"), "other run");
  finish("first");
  assert.equal(await first, "first");
  await assert.rejects(holdRun(one, () => { throw new Error("step failed"); }), /step failed/);
  assert.equal(await holdRun(one, () => "free again"), "free again");
  await assert.rejects(holdRun(path.join(ownTemp, "hold", "none"), () => 1), hasCode("no_run"));
  assert.equal(fs.existsSync(path.join(ownTemp, "hold", "none")), false);
});

test("runs of one project share a folder, are listed, and take it with them when the last one goes", () => {
  const root = path.join(ownTemp, "list", "parts");
  assert.deepEqual(listRuns(root), []);
  const [one, two] = [newRunFolder(root, path.join(ownTemp, "My Project ä")), newRunFolder(root, path.join(ownTemp, "My Project ä"))];
  assert.equal(path.dirname(one), path.dirname(two));
  assert.notEqual(one, two);
  assert.match(path.basename(path.dirname(one)), /^my-project-[0-9a-f]{8}$/);
  assert.match(path.basename(path.dirname(newRunFolder(root, path.join(ownTemp, "日本")))), /^project-[0-9a-f]{8}$/);
  assert.notEqual(path.dirname(one), path.dirname(newRunFolder(root, path.join(ownTemp, "elsewhere", "My Project ä"))));
  for (const runDir of [one, two]) fs.mkdirSync(runPaths(runDir).state, { recursive: true });
  writeRun(one, openRun());
  const found = new Map(listRuns(root).map((entry) => [entry.runDir, entry]));
  assert.equal(found.get(one).run.owner, "me");
  assert.match(found.get(two).problem, /no run/);
  removeEmptyParent(one);
  assert.ok(fs.existsSync(one));
  for (const runDir of [one, two]) fs.rmSync(runDir, { recursive: true });
  removeEmptyParent(one);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(partsRoot({ home: ownTemp }), path.join(ownTemp, ".agent-hub", "parts"));
});
