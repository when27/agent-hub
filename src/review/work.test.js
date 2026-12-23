import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readWork, startWork, updateWork, workOfCall } from "./work.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const chat = { harness: "claude", id: "chat-1" };

function stateDir(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "hub-work-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
  return folder;
}

const workDir = (state) => path.join(state, "local", "review-work");
const onlyFile = (state) => {
  const names = fs.readdirSync(workDir(state));
  assert.equal(names.length, 1);
  return path.join(workDir(state), names[0]);
};

test("a new chat starts its work now, with its folders and process", (t) => {
  const state = stateDir(t);
  assert.equal(readWork(state, chat), undefined);
  startWork(state, { ...chat, pid: 42, folders: ["/no-such-folder", state] }, 1000);
  assert.deepEqual(readWork(state, chat), {
    v: 1, ...chat, pid: 42, folders: ["/no-such-folder", fs.realpathSync.native(state)],
    since: 1000, promptedAt: 1000, waits: 0, wasReminded: false, isSettled: false,
  });
  assert.equal(readWork(state, { ...chat, harness: "codex" }), undefined);
});

test("a second prompt keeps the start of unsettled work and allows a new reminder", (t) => {
  const state = stateDir(t);
  const now = Date.now();
  startWork(state, chat, now);
  updateWork(state, readWork(state, chat), { wasReminded: true, waits: 2 });
  startWork(state, { ...chat, folders: ["/other"] }, now + HOUR);
  const work = readWork(state, chat);
  assert.deepEqual([work.since, work.promptedAt], [now, now + HOUR]);
  assert.equal(work.waits, 2);
  assert.equal(work.wasReminded, false);
  assert.deepEqual(work.folders, ["/other"]);
});

test("settled, too old and future work starts anew", (t) => {
  const state = stateDir(t);
  const now = Date.now();
  const startedAfter = (since, changes, at) => {
    startWork(state, chat, since);
    updateWork(state, readWork(state, chat), { since, isSettled: false, waits: 2, ...changes });
    startWork(state, chat, at);
    const work = readWork(state, chat);
    return [work.since, work.waits, work.isSettled];
  };
  assert.deepEqual(startedAfter(now, { isSettled: true }, now + 1), [now + 1, 0, false]);
  assert.deepEqual(startedAfter(now, {}, now + DAY - 1), [now, 2, false]);
  assert.deepEqual(startedAfter(now, {}, now + DAY), [now + DAY, 0, false]);
  assert.deepEqual(startedAfter(now + HOUR, {}, now), [now, 0, false]);
});

test("damaged, wrong-version and non-object files are ignored and replaced", (t) => {
  const state = stateDir(t);
  startWork(state, { ...chat, pid: 7 }, 1000);
  const file = onlyFile(state);
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  const bad = ["{", "null", "[1]", '"text"', JSON.stringify({ ...good, v: 2 }),
    JSON.stringify({ ...good, since: "1000" }), JSON.stringify({ ...good, folders: undefined }),
    JSON.stringify({ ...good, folders: [1] }), JSON.stringify({ ...good, promptedAt: null })];
  for (const text of bad) {
    fs.writeFileSync(file, text);
    assert.equal(readWork(state, chat), undefined, text);
    assert.equal(workOfCall(state, { harness: "claude", pid: 7 }, state), undefined, text);
  }
  startWork(state, chat, 2000);
  assert.equal(readWork(state, chat).since, 2000);
});

test("files older than two days go when a new chat starts, not on a later prompt", (t) => {
  const state = stateDir(t);
  const now = Date.now();
  for (const id of ["old", "recent"]) startWork(state, { harness: "claude", id }, now);
  const age = (id, ms) => {
    const name = fs.readdirSync(workDir(state)).find((n) => JSON.parse(fs.readFileSync(path.join(workDir(state), n), "utf8")).id === id);
    const time = new Date(now - ms);
    fs.utimesSync(path.join(workDir(state), name), time, time);
  };
  age("old", 2 * DAY + HOUR);
  age("recent", DAY);
  startWork(state, { harness: "claude", id: "recent" }, now);
  assert.ok(readWork(state, { harness: "claude", id: "old" }), "an existing chat cleans nothing");
  age("recent", DAY);
  startWork(state, { harness: "claude", id: "new" }, now);
  assert.equal(readWork(state, { harness: "claude", id: "old" }), undefined);
  assert.ok(readWork(state, { harness: "claude", id: "recent" }));
  assert.equal(fs.readdirSync(workDir(state)).length, 2);
});

test("the chat of a call is found by its process before its id, and never across harnesses", (t) => {
  const state = stateDir(t);
  assert.equal(workOfCall(state, { harness: "claude", id: "a" }, state), undefined, "no folder yet");
  startWork(state, { harness: "claude", id: "a", pid: 10 }, 1000);
  startWork(state, { harness: "claude", id: "b", pid: 20 }, 2000);
  startWork(state, { harness: "codex", id: "c", pid: 30 }, 3000);
  const found = (origin) => workOfCall(state, origin, state)?.chat;
  assert.equal(found({ harness: "claude", pid: 20, id: "a" }), "b");
  assert.equal(found({ harness: "claude", pid: 99, id: "a" }), "a");
  assert.equal(found({ harness: "claude", id: "b" }), "b");
  assert.equal(found({ harness: "claude", pid: 30, id: "c" }), undefined);
  assert.equal(found({ harness: "claude" }), undefined);
  assert.equal(found(undefined), undefined);
  // Back to the first chat in the process of the second one, as /resume does.
  startWork(state, { harness: "claude", id: "a", pid: 20 }, 4000);
  assert.equal(found({ harness: "claude", pid: 20, id: "b" }), "a", "the newest prompt of the process, not the newest work");
  assert.equal(workOfCall(state, { harness: "claude", pid: 20 }, state).since, 1000);
  updateWork(state, readWork(state, { harness: "claude", id: "a" }), { isSettled: true });
  assert.deepEqual(workOfCall(state, { harness: "claude", pid: 20, id: "b" }, state), { chat: "a" }, "settled work has no start, but the call is still from this chat");
});

test("a call without an id gets the newest open work in its folder, and no chat, because that is a guess", (t) => {
  const state = stateDir(t);
  const [project, other] = ["project", "other"].map((name) => path.join(fs.realpathSync.native(state), name));
  for (const folder of [path.join(project, "src"), other]) fs.mkdirSync(folder, { recursive: true });
  const start = (id, folders, at) => startWork(state, { harness: "antigravity", id, folders }, at);
  start("a", [project], 1000);
  start("b", [project], 2000);
  start("c", [other, path.join(project, "src")], 3000);
  const found = (folder, origin = {}) => workOfCall(state, { harness: "antigravity", pid: 5, ...origin }, folder);
  assert.deepEqual(found(project), { since: 3000 }, "a folder below the call's");
  assert.deepEqual(found(path.join(project, "src", "deep")), { since: 3000 }, "a folder above the call's");
  updateWork(state, readWork(state, { harness: "antigravity", id: "c" }), { isSettled: true });
  assert.deepEqual(found(project), { since: 2000 });
  assert.equal(found(other), undefined, "settled work needs no review");
  assert.equal(found(project, { harness: "codex" }), undefined);
  assert.equal(found(project, { id: "unknown" }), undefined, "a known id is never replaced by a guess");
});

test("many chats do not hide the one that calls", (t) => {
  const state = stateDir(t);
  for (let i = 0; i < 250; i += 1) startWork(state, { harness: "claude", id: `chat-${i}` }, 1000 + i);
  for (const i of [0, 100, 249]) assert.equal(workOfCall(state, { harness: "claude", id: `chat-${i}` }, state)?.since, 1000 + i);
});

test("ids with odd characters stay inside the folder and stay apart", (t) => {
  const state = stateDir(t);
  const ids = ["../../escape", "a/b\\c:d*?", "con", "é \u0000", "x".repeat(2000)];
  ids.forEach((id, i) => startWork(state, { harness: "claude", id }, 1000 + i));
  ids.forEach((id, i) => assert.equal(readWork(state, { harness: "claude", id }).since, 1000 + i));
  const names = fs.readdirSync(workDir(state));
  assert.equal(names.length, ids.length);
  for (const name of names) assert.match(name, /^[0-9a-f]{32}\.json$/);
  assert.deepEqual(fs.readdirSync(state), ["local"]);
});
