import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main as partsScript } from "../../dev/parts.js";
import { fingerprint, git, hidePersonalGitSettings, listFiles, makeProject, makeRun, refusal, writeFiles } from "../../dev/parts-fixture.js";
import { takeEditLock } from "../locks.js";
import { confirmMerge, dropPart, endRun, restoreVersion, runStatus, startRun, takeBackLanding } from "./actions.js";
import { PART_LIMITS } from "./repository.js";
import { listRuns, readRun, runPaths } from "./store.js";
import { saveWorkspace } from "../workspaces/store.js";

const IS_WINDOWS = process.platform === "win32";
const ownTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-parts-run-")));
test.after(() => fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 5 }));
hidePersonalGitSettings(ownTemp);

function newBase(t) {
  const base = fs.mkdtempSync(path.join(ownTemp, "case-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

async function newCase(t, files, parts, options = {}) {
  const base = newBase(t);
  const project = makeProject(base, files);
  writeFiles(project, options.uncommitted ?? {});
  return { base, project, run: await makeRun({ project, base, parts, ...options }) };
}

function lowerLimit(t, name, value) {
  const normal = PART_LIMITS[name];
  t.after(() => { PART_LIMITS[name] = normal; });
  PART_LIMITS[name] = value;
}

/** An inner repository added to the project as a gitlink, checked out and on branch main. */
function addInner(project, name = "inner") {
  const folder = path.join(project, name);
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFiles(folder, { "x.txt": "x 1\n" });
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "inner first");
  git(project, "update-index", "--add", "--cacheinfo", `160000,${git(folder, "rev-parse", "HEAD").trim()},${name}`);
  git(project, "commit", "-q", "-m", `add ${name}`);
  return folder;
}

const TWO_FILES = { "api.js": "api 1\r\n", "login.js": "login 1\n", "shared.txt": "shared 1\n", "old/gone.txt": "x\n" };

test("two workers' parts are merged one by one and land as uncommitted changes, with .git untouched", async (t) => {
  const { project, run } = await newCase(t, TWO_FILES, ["api", "login"], { uncommitted: { "mine.txt": "mine\n", "shared.txt": "my draft\n" } });
  git(project, "add", "mine.txt");
  const [before, gitBefore] = [listFiles(project), fingerprint(path.join(project, ".git"))];
  assert.deepEqual(listFiles(run.parts.api), before);
  assert.deepEqual(listFiles(run.merged), before);
  writeFiles(run.parts.api, { "api.js": "api 2\r\n", "old/gone.txt": null, "new/a.txt": "a\n" });
  writeFiles(run.parts.login, { "login.js": "login 2\n" });
  const first = await run.merge("api");
  assert.deepEqual(first, { candidate: "m1", part: "api", conflicts: [], isExact: true, leftOut: { secret: [], ignored: [], unsupported: [] } });
  await assert.rejects(run.merge("login"), refusal("candidate_open", /m1.*api/));
  await run.pass("m1");
  await assert.rejects(run.land(), refusal("not_ready", /login/));
  await run.accept("login");
  assert.deepEqual(listFiles(project), before, "nothing reaches the project before landing");
  const answer = await run.land();
  assert.deepEqual(answer, { outcome: "landed", files: ["api.js", "login.js", "new/a.txt", "old/gone.txt"] });
  assert.deepEqual(listFiles(project), { "api.js": "api 2\r\n", "login.js": "login 2\n", "mine.txt": "mine\n", "new/a.txt": "a\n", "shared.txt": "my draft\n" });
  assert.equal(fingerprint(path.join(project, ".git")), gitBefore);
  assert.equal(fs.existsSync(path.join(project, "old")), false);
  assert.deepEqual(await run.land(), { outcome: "landed", files: [] }, "asked again");
  assert.deepEqual(await takeBackLanding(run, run.context), { outcome: "taken back", kept: [] });
  assert.deepEqual(listFiles(project), before);
  assert.equal(fs.existsSync(path.join(project, "new")), false, "a folder that landing made goes too");
});

test("what a test command left in `merged` is put back, and the packages count as gone when that needs a fresh folder", async (t) => {
  const { run } = await newCase(t, { "a.txt": "1\n", ".gitignore": "packages/\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n" });
  const { candidate } = await run.merge("one");
  await run.save(candidate);
  const restore = () => restoreVersion(run, run.context);
  const resets = () => readRun(run.runDir).resets ?? 0;
  const before = resets();
  writeFiles(run.merged, { "packages/x.js": "x", "a.txt": "3\n", "report.xml": "junk" });
  assert.deepEqual((await restore()).changed.sort(), ["a.txt", "report.xml"]);
  assert.deepEqual([listFiles(run.merged), resets()], [{ ".gitignore": "packages/\n", "a.txt": "2\n", "packages/x.js": "x" }, before]);
  assert.deepEqual(await restore(), { changed: [] });
  git(run.merged, "init", "-q", "other"); // a repository in the folder cannot be saved, so everything is made anew
  writeFiles(run.merged, { "other/x.txt": "x" });
  assert.deepEqual((await restore()).changed, ["other/"]);
  assert.deepEqual([listFiles(run.merged), resets()], [{ ".gitignore": "packages/\n", "a.txt": "2\n" }, before + 1]);
  assert.match(git(run.merged, "status", "--short"), /M a\.txt/, "git in the folder still shows the merge");
});

test("a conflict has to be solved, and leftover markers are refused", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "pic.bin": Buffer.from([0, 1]) }, ["one", "two"]);
  writeFiles(run.parts.one, { "a.txt": "one\n", "pic.bin": Buffer.from([0, 2]) });
  writeFiles(run.parts.two, { "a.txt": "two\n", "pic.bin": Buffer.from([0, 3]) });
  await run.accept("one");
  const { candidate, conflicts } = await run.merge("two");
  assert.deepEqual(conflicts.sort(), ["a.txt", "pic.bin"]);
  assert.match(git(run.merged, "status", "--short"), /M a\.txt/, "git in the folder shows the merge");
  await assert.rejects(run.save(candidate), refusal("conflict_markers", /a\.txt/));
  writeFiles(run.merged, { "a.txt": "<<<<<<< not from this merge\none and two\n" });
  const saved = await run.save(candidate);
  assert.deepEqual(saved.changedByMerger, ["a.txt"]);
  assert.deepEqual(saved.untouchedConflicts, ["pic.bin"], "git leaves no marker in a picture, so this is said");
  await run.confirm(candidate, saved.version);
  await run.land();
  assert.equal(fs.readFileSync(path.join(project, "a.txt"), "utf8"), "<<<<<<< not from this merge\none and two\n");
});

test("what was tested is what counts: a change after the test makes it void", async (t) => {
  const { run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  const { candidate } = await run.merge("api");
  for (const version of ["0".repeat(40), undefined, null]) await assert.rejects(run.confirm(candidate, version), refusal("other_version"), String(version));
  const { version } = await run.save(candidate);
  await assert.rejects(run.confirm(candidate, version, [{ command: "npm test", exitCode: 1 }]), refusal("failed_test", /npm test/));
  for (const commands of [undefined, [], [{ command: "npm test" }], [{ exitCode: 0 }], "npm test"]) {
    await assert.rejects(run.confirm(candidate, version, commands ?? null), refusal("commands"), JSON.stringify(commands));
  }
  writeFiles(run.merged, { "report.txt": "the tests wrote this\n" });
  await assert.rejects(run.confirm(candidate, version), refusal("changed_since_test", /report\.txt/));
  fs.rmSync(path.join(run.merged, "report.txt"));
  await assert.rejects(run.confirm(candidate, version), refusal("other_version"), "also when the change is gone again");
  const again = await run.save(candidate);
  assert.equal(again.version, version);
  assert.deepEqual(await run.confirm(candidate, again.version), { candidate, part: "api", outcome: "confirmed" });
});

test("late, repeated and mixed-up decisions change nothing", async (t) => {
  const { run } = await newCase(t, TWO_FILES, ["api", "login"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  writeFiles(run.parts.login, { "login.js": "login 2\n" });
  const first = await run.merge("api");
  assert.deepEqual(await run.merge("api"), { candidate: "m1", part: "api", conflicts: [], isExact: true }, "asked twice, merged once");
  const { version } = await run.save(first.candidate);
  await run.confirm("m1", version);
  await run.merge("login");
  const before = readRun(run.runDir);
  assert.deepEqual(await run.confirm("m1", version), { candidate: "m1", part: "api", outcome: "confirmed" });
  await assert.rejects(run.confirm("m1", "0".repeat(40)), refusal("settled"));
  await assert.rejects(run.confirm("m1", undefined), refusal("other_version"));
  await assert.rejects(run.reject("m1"), refusal("settled", /confirmed/));
  await assert.rejects(run.save("m1"), refusal("other_candidate"));
  await assert.rejects(run.reject("m9"), refusal("other_candidate"));
  assert.deepEqual(readRun(run.runDir), before);
  await run.reject("m2");
  assert.deepEqual(await run.reject("m2"), { candidate: "m2", part: "login", outcome: "rejected" });
  await assert.rejects(run.confirm("m2", version), refusal("settled", /rejected/));
});

test("a rejected merge leaves nothing in `merged`, not even behind a link, and the part can come again", async (t) => {
  const { base, run } = await newCase(t, { ...TWO_FILES, ".gitignore": "node_modules/\n" }, ["api", "login"]);
  const clean = listFiles(run.merged);
  const outside = path.join(base, "outside");
  writeFiles(outside, { "keep.txt": "keep\n" });
  writeFiles(run.parts.api, { "api.js": "broken\n" });
  const { candidate } = await run.merge("api");
  writeFiles(run.merged, { "node_modules/x/index.js": "installed\n", "tried.txt": "the merger tried this\n", "login.js": null });
  fs.symlinkSync(outside, path.join(run.merged, "linked"), "junction");
  const answer = await run.reject(candidate, "  api.js is broken  ");
  assert.equal(answer.outcome, "rejected");
  assert.ok(answer.notKept.length, "a link cannot be kept, which is said");
  assert.deepEqual(listFiles(run.merged), clean);
  assert.equal(git(run.merged, "status", "--short", "--ignored"), "");
  assert.deepEqual(listFiles(outside), { "keep.txt": "keep\n" });
  assert.deepEqual(runStatus(run).parts.api, { state: "sent back", rounds: 1, reason: "api.js is broken" });
  assert.equal(git(runPaths(run.runDir).repo, "show", "refs/kept/m1/rejected:tried.txt"), "the merger tried this\n");
  writeFiles(run.parts.api, { "api.js": "works\n" });
  await run.accept("api");
  assert.equal(listFiles(run.merged)["api.js"], "works\n");
  await assert.rejects(run.reject("m2", " "), refusal("settled"));
});

test("your own changes during the run are merged and tested before anything lands", async (t) => {
  const { project, run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n", "shared.txt": "from the worker\n" });
  await run.accept("api");
  writeFiles(project, { "login.js": "I changed this\n", "shared.txt": "from me\n" });
  const mine = listFiles(project);
  const answer = await run.land();
  assert.deepEqual([answer.outcome, answer.part, answer.conflicts], ["merge", "your-changes", ["shared.txt"]]);
  assert.deepEqual(await run.land(), { outcome: "merge", candidate: "m2", part: "your-changes", conflicts: ["shared.txt"], isExact: false }, "asked again");
  assert.deepEqual(listFiles(project), mine);
  writeFiles(run.merged, { "shared.txt": "from both\n" });
  await run.pass("m2");
  writeFiles(project, { "later.txt": "and one more\n" });
  assert.equal((await run.land()).candidate, "m3", "changed again, so merged again");
  await run.pass("m3");
  assert.deepEqual((await run.land()).files, ["api.js", "shared.txt"]);
  assert.deepEqual(listFiles(project), { ...mine, "api.js": "api 2\n", "shared.txt": "from both\n", "later.txt": "and one more\n" });
  await takeBackLanding(run, run.context);
  assert.deepEqual(listFiles(project), { ...mine, "later.txt": "and one more\n" }, "your changes stay, only the landing goes");
});

test("landing refuses a file in the way that the copies did not contain", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", ".gitignore": "*.log\nlocal/\n" }, ["one"], { uncommitted: { "run.log": "my log\n" } });
  writeFiles(run.parts.one, { ".gitignore": "local/\n", "run.log": "from the worker\n", "a.txt": "2\n" });
  await run.accept("one");
  const before = listFiles(project);
  await assert.rejects(run.land(), refusal("in_the_way", /run\.log/));
  assert.deepEqual(listFiles(project), before);
  assert.equal(runStatus(run).state, "open");
  fs.rmSync(path.join(project, "run.log"));
  assert.equal((await run.land()).outcome, "landed");
  assert.equal(fs.readFileSync(path.join(project, "run.log"), "utf8"), "from the worker\n");
});

test("landing waits for the same branch and for helpers that still edit", async (t) => {
  const { project, run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  const lock = (folder) => takeEditLock({ lockDir: path.join(run.context.stateDir, "locks"), folder, info: { agent: "deepseek" } });
  const worker = await lock(run.parts.api);
  await assert.rejects(run.merge("api"), refusal("folder_busy", /deepseek is still working/));
  worker.release();
  const { candidate } = await run.merge("api");
  const merger = await lock(run.merged);
  await assert.rejects(run.save(candidate), refusal("folder_busy"));
  await assert.rejects(run.reject(candidate), refusal("folder_busy"));
  await assert.rejects(endRun({ ...run, discard: true }, run.context), refusal("folder_busy"));
  merger.release();
  await run.pass(candidate);
  const helper = await lock(path.join(project, "old"));
  await assert.rejects(run.land(), refusal("folder_busy"));
  helper.release();
  git(project, "checkout", "-q", "-b", "other");
  await assert.rejects(run.land(), refusal("other_branch", /refs\/heads\/main/));
  git(project, "checkout", "-q", "main");
  git(project, "commit", "-q", "--allow-empty", "-m", "a commit on the same branch is fine");
  assert.equal((await run.land()).outcome, "landed");
  const free = await lock(project);
  assert.ok(free.release, "no lock is left behind");
  free.release();
});

test("only the chat that started a run takes its steps", async (t) => {
  const { run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  const other = { ...run, owner: "chat-2" };
  await assert.rejects(dropPart({ ...other, part: "api" }, run.context), refusal("not_owner"));
  await assert.rejects(endRun({ ...other, discard: true }, run.context), refusal("not_owner"));
  await assert.rejects(startRun({ project: run.project, parts: ["a"], owner: "" }, run.context), refusal("not_owner"));
  assert.equal(runStatus(other).parts.api.state, "working", "everybody may look");
  const both = await Promise.allSettled([run.merge("api"), run.merge("api")]);
  const refused = both.filter((result) => result.status === "rejected");
  assert.ok(refused.every((result) => result.reason.code === "busy"), "two at once: one waits its turn");
  assert.equal(readRun(run.runDir).count, 1);
});

test("the project's rules for workers hold for a run, at the start and when it lands", async (t) => {
  const { project, base, run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  await run.accept("api");
  const before = listFiles(project);
  const settings = [
    [{ editLocks: false }, "edit_locks"], [{ approvalGates: { edit: { default: "deny" } } }, "policy_denied"],
    [{ approvalGates: { edit: { roles: { implementor: "deny" } } } }, "policy_denied"],
    [{ approvalGates: { edit: { default: "confirm" } } }, "approval_required"], [{ approvalGates: "typo" }, "invalid_policy"],
  ];
  for (const [config, code] of settings) {
    run.context.config = config;
    await assert.rejects(run.land(), refusal(code), JSON.stringify(config));
    await assert.rejects(startRun({ project, parts: ["x"], owner: "me" }, run.context), refusal(code), JSON.stringify(config));
  }
  assert.deepEqual(listFiles(project), before);
  assert.equal(listRuns(path.join(base, "parts")).length, 1, "a refused start leaves nothing behind");
  run.context.approval = { interactive: true, approved: true };
  run.context.config = { approvalGates: { edit: { default: "confirm" } } };
  assert.equal((await run.land()).outcome, "landed");
});

test("a run in a subfolder needs the permission of the project and of the subfolder", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "app/a.txt": "1\n", "b.txt": "1\n" });
  const app = path.join(project, "app");
  const stateDir = path.join(base, "hub");
  const config = { agents: {} };
  for (const ruled of [project, app]) {
    fs.rmSync(stateDir, { recursive: true, force: true });
    const run = await makeRun({ project: app, base, parts: ["one"] });
    writeFiles(run.parts.one, { "a.txt": "2\n" });
    await run.accept("one");
    await saveWorkspace(stateDir, "careful", { path: ruled, settings: { approvalGates: { edit: { roles: { implementor: "deny" } } } } }, { config });
    if (ruled === project) await saveWorkspace(stateDir, "free", { path: app, settings: {} }, { config });
    const context = { ...run.context, config, stateDir };
    await assert.rejects(startRun({ project: app, parts: ["x"], owner: "me" }, context), refusal("policy_denied"), ruled);
    run.context.config = config;
    run.context.stateDir = stateDir;
    await assert.rejects(run.land(), refusal("policy_denied"), ruled);
  }
  assert.equal(listFiles(project)["app/a.txt"], "1\n");
});

test("a start that fails leaves nothing behind, and one inside a subfolder works in that folder", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "app/a.txt": "1\n", "b.txt": "1\n" });
  const context = { config: {}, stateDir: path.join(base, "hub"), root: path.join(base, "parts") };
  await assert.rejects(startRun({ project, parts: ["merged"], owner: "me" }, context), refusal("names"));
  for (const root of [path.join(project, "copies"), base]) {
    await assert.rejects(startRun({ project, parts: ["a"], owner: "me" }, { ...context, root }), refusal("overlap"), root);
  }
  assert.equal(fs.existsSync(path.join(project, "copies")), false, "a refused start does not even make a folder");
  const { files } = PART_LIMITS;
  PART_LIMITS.files = 1;
  try {
    await assert.rejects(startRun({ project, parts: ["a"], owner: "me" }, context), refusal("too_large"));
  } finally {
    PART_LIMITS.files = files;
  }
  assert.deepEqual(listRuns(context.root), []);
  assert.deepEqual(fs.readdirSync(context.root), []);
  const run = await startRun({ project: path.join(project, "app"), parts: ["a"], owner: "me" }, context);
  assert.deepEqual([path.basename(run.parts.a), path.basename(run.merged)], ["app", "app"]);
  assert.deepEqual(fs.readdirSync(run.parts.a), ["a.txt"]);
  assert.equal(run.project, project);
});

test("a run with work that never landed is only deleted when that is said", async (t) => {
  const { base, run } = await newCase(t, TWO_FILES, ["api", "login", "idle"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  writeFiles(run.parts.login, { "login.js": "login 2\n" });
  await assert.rejects(run.merge("idle"), refusal("nothing_to_merge", /idle changed nothing/));
  writeFiles(run.parts.idle, { ".env": "x\n" });
  await assert.rejects(run.merge("idle"), refusal("nothing_to_merge", /never merged: \.env/));
  writeFiles(run.parts.idle, { ".env": null });
  await dropPart({ ...run, part: "idle" }, run.context);
  assert.deepEqual(await dropPart({ ...run, part: "idle" }, run.context), { part: "idle", outcome: "dropped" });
  await run.accept("api");
  await dropPart({ ...run, part: "login" }, run.context);
  await assert.rejects(endRun(run, run.context), (error) => {
    assert.deepEqual(error.lost, [{ part: "api", reason: "merged, but never landed" }, { part: "login", reason: "dropped, never merged" }]);
    return refusal("not_landed", /api.*login/)(error);
  });
  await run.land();
  writeFiles(run.parts.api, { "api.js": "api 3\n" });
  await assert.rejects(endRun(run, run.context), (error) => {
    assert.deepEqual(error.lost.map((entry) => entry.part), ["api", "login"]);
    return true;
  });
  assert.ok(fs.existsSync(run.parts.api));
  assert.deepEqual(await endRun({ ...run, discard: true }, run.context), { run: run.run, outcome: "ended", kept: [] });
  assert.deepEqual(fs.readdirSync(path.join(base, "parts")), []);
  assert.throws(() => runStatus(run), refusal("no_run"));
});

test("files that never travel are named when a part is merged, and again before a run is deleted", async (t) => {
  const { run } = await newCase(t, { "a.txt": "1\n", ".gitignore": "build/\nnode_modules/\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n", "build/settings.txt": "a worker put this in an ignored folder\n", ".env": "x\n" });
  const { candidate, leftOut } = await run.merge("one");
  assert.deepEqual(leftOut, { secret: [".env"], ignored: ["build/"], unsupported: [] });
  await run.pass(candidate);
  await run.land();
  writeFiles(run.merged, { "a.txt": "changed after the merge was confirmed\n", "id_rsa": "x\n" });
  await assert.rejects(endRun(run, run.context), (error) => {
    assert.deepEqual(error.lost, [
      { part: "one", reason: "has files that are never merged: .env" }, { part: "merged", reason: "has files that are never merged: id_rsa" },
      { part: "merged", reason: "changed after the last merge was confirmed" },
    ]);
    return refusal("not_landed")(error);
  });
});

test("a merge that cannot be kept because it is too large can still be rejected", async (t) => {
  const { run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  const { candidate } = await run.merge("api");
  lowerLimit(t, "totalBytes", 4);
  await assert.rejects(run.save(candidate), refusal("too_large"));
  const answer = await run.reject(candidate);
  assert.match(answer.notKept[0], /larger than/, "it says what is lost");
  assert.equal(listFiles(run.merged)["api.js"], "api 1\r\n");
});

test("a project without a branch lands on the same commit only, and a merge without tests needs a reason", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n" });
  git(project, "checkout", "-q", "--detach");
  const run = await makeRun({ project, base, parts: ["one"] });
  writeFiles(run.parts.one, { "a.txt": "2\n" });
  const { candidate } = await run.merge("one");
  const { version } = await run.save(candidate);
  const answer = await confirmMerge({ ...run, candidate, version, commands: [], untested: "only a text changed" }, run.context);
  assert.equal(answer.outcome, "confirmed");
  assert.equal(readRun(run.runDir).settled[0].untested, "only a text changed");
  git(project, "commit", "-q", "--allow-empty", "-m", "elsewhere");
  await assert.rejects(run.land(), refusal("other_branch"));
  git(project, "checkout", "-q", "--detach", "HEAD~1");
  assert.equal((await run.land()).outcome, "landed");
});

test("taking back stops at a locked file, and goes on from there", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "b.txt": "1\n" }, ["one"]);
  const before = listFiles(project);
  writeFiles(run.parts.one, { "a.txt": "2\n", "b.txt": null, "c.txt": "2\n" });
  await run.accept("one");
  await run.land();
  const real = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (file) => {
    if (file === path.join(project, "c.txt")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return real(file);
  });
  const answer = await takeBackLanding(run, run.context);
  assert.deepEqual([answer.outcome, answer.stopped.path], ["stopped", "c.txt"]);
  t.mock.restoreAll();
  assert.deepEqual(await takeBackLanding(run, run.context), { outcome: "taken back", kept: [] });
  assert.deepEqual(listFiles(project), before);
});

test("landing that was interrupted does not go on when another branch is checked out", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "b.txt": "1\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n", "b.txt": "2\n" });
  await run.accept("one");
  const real = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(project, "b.txt")) throw Object.assign(new Error("disk"), { code: "EIO" });
    return real(from, to);
  });
  assert.equal((await run.land()).outcome, "stopped");
  t.mock.restoreAll();
  git(project, "stash", "-q");
  git(project, "checkout", "-q", "-b", "other");
  await assert.rejects(run.land(), refusal("other_branch"));
  assert.equal(listFiles(project)["b.txt"], "1\n");
});

test("the script for trying a run by hand goes through a whole run", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.js": "1;\n" });
  const script = (...args) => partsScript(args, { base: path.join(base, "copies") });
  const { runDir, parts } = await script("start", project, "one", "two");
  await assert.rejects(script("save", runDir), refusal("no_candidate"));
  writeFiles(parts.one, { "a.js": "2;\n" });
  await script("merge", runDir, "one");
  await assert.rejects(script("confirm", runDir), refusal("usage"));
  await assert.rejects(script("confirm", runDir, process.execPath, "--check", "a.js"), refusal("other_version"));
  await script("save", runDir);
  await assert.rejects(script("confirm", runDir, process.execPath, "-e", "process.exit(3)"), refusal("failed_test"));
  await script("confirm", runDir, process.execPath, "--check", "a.js");
  await script("drop", runDir, "two");
  assert.equal((await script("land", runDir)).outcome, "landed");
  assert.equal((await script("status", runDir)).state, "landed");
  await script("back", runDir);
  assert.equal(listFiles(project)["a.js"], "1;\n");
  await assert.rejects(script("end", runDir), refusal("not_landed"));
  await script("end", runDir, "--discard");
  await assert.rejects(script("toString", runDir), refusal("usage"));
  await assert.rejects(script("land"), refusal("usage"));
});

test("a landed run without other work ends without a question", async (t) => {
  const { base, project, run } = await newCase(t, TWO_FILES, ["api"]);
  writeFiles(run.parts.api, { "api.js": "api 2\n" });
  await run.accept("api");
  await run.land();
  await endRun(run, run.context);
  assert.deepEqual(fs.readdirSync(path.join(base, "parts")), []);
  assert.equal(listFiles(project)["api.js"], "api 2\n");
});

test("landing stops at a locked file and goes on when it is free", { skip: !IS_WINDOWS && "only Windows locks open files" }, async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "b.txt": "1\n", "c.txt": "1\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n", "b.txt": "2\n", "c.txt": "2\n" });
  await run.accept("one");
  const real = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith("b.txt") && to.startsWith(project)) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return real(from, to);
  });
  const answer = await run.land();
  assert.equal(answer.outcome, "stopped");
  assert.match(`${answer.stopped.path} ${answer.stopped.reason}`, /b\.txt .*EPERM/);
  assert.equal(runStatus(run).state, "landing");
  await assert.rejects(run.merge("one"), refusal("landing"));
  await assert.rejects(endRun(run, run.context), (error) => {
    assert.equal(error.code, "landing");
    assert.match(error.message, /parts_land[^]*agent-hub parts land /);
    assert.match(error.message, /parts_end[^]*discard: true[^]*agent-hub parts end [^]+--discard/);
    return true;
  });
  t.mock.restoreAll();
  assert.equal((await run.land()).outcome, "landed");
  assert.deepEqual(listFiles(project), { "a.txt": "2\n", "b.txt": "2\n", "c.txt": "2\n" });
});

test("ending a stopped landing with discard takes the landing back first and then ends the run", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "b.txt": "1\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n", "b.txt": "2\n" });
  await run.accept("one");
  const real = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(project, "b.txt")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return real(from, to);
  });
  assert.equal((await run.land()).outcome, "stopped");
  assert.equal(runStatus(run).state, "landing");
  assert.equal(listFiles(project)["a.txt"], "2\n");
  t.mock.restoreAll();
  assert.deepEqual(await endRun({ ...run, discard: true }, run.context), { run: run.run, outcome: "ended", kept: [] });
  assert.deepEqual(listFiles(project), { "a.txt": "1\n", "b.txt": "1\n" });
  assert.equal(fs.existsSync(run.runDir), false);
});

test("ending a stopped landing leaves a file that the user changed meanwhile, and stays when a file is locked", async (t) => {
  const { project, run } = await newCase(t, { "a.txt": "1\n", "b.txt": "1\n", "c.txt": "1\n" }, ["one"]);
  writeFiles(run.parts.one, { "a.txt": "2\n", "b.txt": "2\n", "c.txt": "2\n" });
  await run.accept("one");
  const lock = (name) => {
    const real = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (to === path.join(project, name)) throw Object.assign(new Error("locked"), { code: "EPERM" });
      return real(from, to);
    });
  };
  lock("c.txt");
  assert.equal((await run.land()).outcome, "stopped");
  t.mock.restoreAll();
  writeFiles(project, { "a.txt": "mine\n" });
  lock("b.txt");
  await assert.rejects(endRun({ ...run, discard: true }, run.context), (error) => error.code === "landing" && /b\.txt/.test(error.message));
  t.mock.restoreAll();
  assert.equal(runStatus(run).state, "landing");
  assert.deepEqual(await endRun({ ...run, discard: true }, run.context), { run: run.run, outcome: "ended", kept: ["a.txt"] });
  assert.deepEqual(listFiles(project), { "a.txt": "mine\n", "b.txt": "1\n", "c.txt": "1\n" });
});

test("a part's changes in an inner repository land in its working tree, never in a .git folder", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n" });
  const inner = addInner(project);
  const run = await makeRun({ project, base, parts: ["one"] });
  writeFiles(run.parts.one, { "inner/x.txt": "x 2\n", "inner/new.txt": "new\n" });
  await run.accept("one");
  const [outerGit, innerGit] = [fingerprint(path.join(project, ".git")), fingerprint(path.join(inner, ".git"))];
  const gitlink = git(project, "ls-files", "--stage", "inner");
  const answer = await run.land();
  assert.equal(answer.outcome, "landed");
  assert.deepEqual(answer.files.sort(), ["inner/new.txt", "inner/x.txt"]);
  assert.equal(fs.readFileSync(path.join(inner, "x.txt"), "utf8"), "x 2\n");
  assert.equal(fs.readFileSync(path.join(inner, "new.txt"), "utf8"), "new\n");
  assert.equal(fingerprint(path.join(project, ".git")), outerGit, "the outer .git stays as it was");
  assert.equal(fingerprint(path.join(inner, ".git")), innerGit, "the inner .git stays as it was");
  assert.equal(git(project, "ls-files", "--stage", "inner"), gitlink, "the gitlink stays as it was");
});

test("the user's changes in an inner repository during the run are merged before landing", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n" });
  const inner = addInner(project);
  const run = await makeRun({ project, base, parts: ["one"] });
  writeFiles(run.parts.one, { "inner/new.txt": "worker\n" });
  await run.accept("one");
  writeFiles(inner, { "x.txt": "user\n" });
  const answer = await run.land();
  assert.equal(answer.outcome, "merge");
  await run.pass(answer.candidate);
  assert.equal((await run.land()).outcome, "landed");
  assert.equal(fs.readFileSync(path.join(inner, "x.txt"), "utf8"), "user\n");
  assert.equal(fs.readFileSync(path.join(inner, "new.txt"), "utf8"), "worker\n");
});

test("another branch or commit in an inner repository stops landing, as for the project", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n" });
  const inner = addInner(project);
  const run = await makeRun({ project, base, parts: ["one"] });
  writeFiles(run.parts.one, { "inner/x.txt": "x 2\n" });
  await run.accept("one");
  git(inner, "checkout", "-q", "-b", "other");
  await assert.rejects(run.land(), refusal("other_branch", /inner/));
  git(inner, "checkout", "-q", "main");
  git(inner, "commit", "-q", "--allow-empty", "-m", "a commit on the same branch is fine");
  assert.equal((await run.land()).outcome, "landed");
});

test("landing also stops at a path that Git keeps out of the folder only since the run started", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n", "b/c.txt": "1\n" });
  const run = await makeRun({ project, base, parts: ["one"] });
  assert.equal(readRun(run.runDir).sparse?.length ?? 0, 0);
  writeFiles(run.parts.one, { "b/c.txt": "worker\n" });
  await run.accept("one");
  git(project, "update-index", "--skip-worktree", "b/c.txt");
  fs.rmSync(path.join(project, "b"), { recursive: true, force: true });
  const merge = await run.land(); // it looks as if the user had deleted the file
  assert.deepEqual([merge.outcome, merge.conflicts], ["merge", ["b/c.txt"]]);
  writeFiles(run.merged, { "b/c.txt": "worker\n" });
  await run.pass(merge.candidate);
  const answer = await run.land();
  assert.deepEqual([answer.outcome, answer.stopped.path], ["stopped", "b/c.txt"]);
  assert.equal(fs.existsSync(path.join(project, "b")), false);
});

test("landing stops at a path Git keeps out of a sparse checkout and writes nothing", async (t) => {
  const base = newBase(t);
  const project = makeProject(base, { "a.txt": "1\n", "b/c.txt": "1\n" });
  git(project, "update-index", "--skip-worktree", "b/c.txt");
  fs.rmSync(path.join(project, "b"), { recursive: true, force: true });
  const run = await makeRun({ project, base, parts: ["one"] });
  assert.deepEqual(readRun(run.runDir).sparse, ["b/c.txt"]);
  writeFiles(run.parts.one, { "b/c.txt": "worker\n", "a.txt": "2\n" });
  await run.accept("one");
  const before = listFiles(project);
  const answer = await run.land();
  assert.equal(answer.outcome, "stopped");
  assert.equal(answer.stopped.path, "b/c.txt");
  assert.match(answer.stopped.reason, /skip-worktree|sparse/i);
  assert.deepEqual(listFiles(project), before);
  assert.equal(fs.existsSync(path.join(project, "b/c.txt")), false);
  assert.match(git(project, "ls-files", "-v", "b/c.txt"), /^S /);
});
