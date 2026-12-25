import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { git, hidePersonalGitSettings, makeProject } from "../../dev/parts-fixture.js";
import { codeChangedSince } from "./changes.js";
import { landedContents, rememberLanding, reviewStart } from "./landed.js";

const DAY = 24 * 3600 * 1000;
const FROM = "a".repeat(40);
const START = { commit: FROM, changed: {} };
const blob = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

function setUp(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-landed-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, "project");
  fs.mkdirSync(project);
  const write = (name, text) => fs.writeFileSync(path.join(project, name), text);
  return { stateDir: path.join(base, "hub"), project, write, base };
}

test("a landed file counts as reviewed until its content changes", (t) => {
  const { stateDir, project, write } = setUp(t);
  write("a.js", "äb\r\n");
  write("b.js", "b");
  assert.deepEqual(rememberLanding(stateDir, project, [{ path: "a.js", hash: blob("äb\r\n") }, { path: "gone.js", hash: null }], START), []);
  const check = () => ["a.js", "b.js", "gone.js", "constructor"].map(landedContents(stateDir, project)).map((from) => from === FROM);
  assert.deepEqual(check(), [true, false, true, false]);
  write("a.js", "äb\n");
  write("gone.js", "");
  assert.deepEqual(check(), [false, false, false, false]);
  write("a.js", "äb\r\n");
  assert.equal(check()[0], true, "the same content again is still the reviewed one");
  fs.rmSync(path.join(project, "a.js"));
  fs.mkdirSync(path.join(project, "a.js"));
  assert.equal(check()[0], false);
});

test("landings add up, end after two days, and belong to one project", (t) => {
  const { stateDir, project, write, base } = setUp(t);
  write("a.js", "a");
  write("b.js", "b");
  const now = Date.now();
  rememberLanding(stateDir, project, [{ path: "a.js", hash: blob("a") }], START, now - 3 * DAY / 2);
  rememberLanding(stateDir, project, [{ path: "b.js", hash: blob("b") }], START, now);
  const at = (time) => ["a.js", "b.js"].map(landedContents(stateDir, project, time)).map((from) => from === FROM);
  assert.deepEqual(at(now), [true, true]);
  assert.deepEqual(at(now + DAY), [false, true]);
  assert.deepEqual(at(now + 2 * DAY), [false, false]);
  const other = path.join(base, "other");
  fs.cpSync(project, other, { recursive: true });
  assert.equal(landedContents(stateDir, other)("b.js"), undefined);
});

test("a damaged record proves nothing and is replaced by the next landing", (t) => {
  const { stateDir, project, write } = setUp(t);
  write("a.js", "a");
  fs.mkdirSync(path.join(project, "folder.js"));
  rememberLanding(stateDir, project, [{ path: "a.js", hash: blob("a") }], START);
  const folder = path.join(stateDir, "local", "landed-parts");
  const [name] = fs.readdirSync(folder);
  const entry = { hash: blob("a"), from: FROM, at: Date.now() };
  const damaged = [
    "", "{", "[]", "null", '{"v":1,"files":[]}', JSON.stringify({ v: 2, files: { "a.js": entry } }),
    ...[null, [], {}, { ...entry, at: undefined }, { ...entry, at: String(entry.at) }, { ...entry, at: entry.at + 9 * DAY }, { ...entry, from: undefined },
      { ...entry, from: "HEAD" }, { ...entry, hash: undefined }, { ...entry, hash: "x" }].map((one) => JSON.stringify({ v: 1, files: { "a.js": one, "folder.js": one } })),
  ];
  for (const text of damaged) {
    fs.writeFileSync(path.join(folder, name), text);
    assert.deepEqual(["a.js", "folder.js"].map(landedContents(stateDir, project)), [undefined, undefined], text);
  }
  rememberLanding(stateDir, project, [{ path: "a.js", hash: blob("a") }], START);
  assert.equal(landedContents(stateDir, project)("a.js"), FROM);
  assert.deepEqual(fs.readdirSync(folder), [name], "no temporary file is left");
});

test("work that was in a file before a run does not count as reviewed by it, whether committed or not", async (t) => {
  const { base, stateDir } = setUp(t);
  hidePersonalGitSettings(base);
  const project = makeProject(base, { "early.js": "1\n", "open.js": "1\n", "clean.js": "1\n", "again.js": "1\n" });
  const write = (name, text) => fs.writeFileSync(path.join(project, name), text);
  const commit = (message, at) => git(project, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qam", message, `--date=${at}`);
  const since = Date.now() + 5000; // the first commit is older, and everything from here on belongs to the work
  process.env.GIT_COMMITTER_DATE = new Date(since + 60_000).toISOString();
  t.after(() => { delete process.env.GIT_COMMITTER_DATE; });
  write("early.js", "1\nnobody reviewed this commit\n");
  commit("groundwork", process.env.GIT_COMMITTER_DATE);
  write("open.js", "1\nnobody reviewed this either\n");
  write("again.js", "1\nlanded by an earlier run\n");
  const files = (names) => names.map((name) => ({ path: name, hash: blob(fs.readFileSync(path.join(project, name), "utf8")), isShared: name === "shared.js" }));
  rememberLanding(stateDir, project, files(["again.js"]), await reviewStart(stateDir, project).then((start) => ({ ...start, changed: {} })));
  const start = await reviewStart(stateDir, project);
  assert.deepEqual(start.changed, { "open.js": null, "again.js": start.commit });

  const names = ["early.js", "open.js", "clean.js", "again.js", "new.js", "shared.js"];
  for (const name of names) fs.appendFileSync(path.join(project, name), "from the run\n");
  assert.deepEqual(rememberLanding(stateDir, project, files(names), start), ["open.js", "shared.js"]);
  for (const name of names) fs.utimesSync(path.join(project, name), new Date(since + 60_000), new Date(since + 60_000));
  const seen = async (from) => (await codeChangedSince(project, from, landedContents(stateDir, project))).files;
  assert.equal(await codeChangedSince(project, since).then((all) => all.files), 6);
  assert.equal(await seen(since), 3, "early.js, open.js and shared.js hold work that no run looked at");
  assert.equal(await seen(since + 120_000), 0, "nothing changed after that");
});
