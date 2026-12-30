// The whole way of the testing tools: a real Git project with a real index, planned, run and repeated through the service.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isAlive, takeSlot } from "../locks.js";
import { programFile } from "../executable-lookup.js";
import { createProjectIndex } from "../project-index.js";
import { openRepository } from "../safe-git.js";
import { commandEnvironment } from "../supervised-process.js";
import { compareFailure, createTesting } from "./service.js";
import { createStore } from "./store.js";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args],
  { cwd, encoding: "utf8", windowsHide: true });
const passing = (name) => `import test from "node:test";\ntest(${JSON.stringify(name)}, () => {});\n`;

const FILES = {
  "package.json": '{"type":"module","scripts":{"test":"node --test"}}',
  ".gitignore": "ignored/\n",
  "src/add.js": "export const add = (a, b) => a + b;\n",
  "src/add.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "./add.js";\n' +
    'test("adds", () => { assert.equal(add(1, 2), 3); });\ntest("adds zero", () => { assert.equal(add(1, 0), 1); });\n',
  "src/sum.js": 'import { add } from "./add.js";\nexport const sum = (list) => list.reduce(add, 0);\n',
  "src/total.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { sum } from "./sum.js";\ntest("sums", () => { assert.equal(sum([1, 2, 3]), 6); });\n',
  "src/other.test.js": passing("other"),
};

/** A folder with a committed project and a hub state of its own. Nothing here touches the state of this checkout. */
async function createProject(t, files = FILES, { isRepository = true, config = {}, isReadOnly, openGit } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub testing ")));
  const root = path.join(base, "project"), stateDir = path.join(base, "state");
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  if (isRepository) {
    git(root, "init", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-m", "first");
  }
  const manager = createProjectIndex({ root, stateBase: path.join(base, "index"), env: {} });
  t.after(async () => {
    await manager.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const opened = await manager.activate(".");
  assert.equal(opened.error, undefined);
  const service = createTesting({ stateDir, config, isReadOnly, openGit, withProject: (use) => manager.withProject(use) });
  const waitFor = async (name) => {
    const file = path.join(root, name);
    for (const until = Date.now() + 15_000; !fs.existsSync(file) || !fs.readFileSync(file, "utf8"); await new Promise((done) => { setTimeout(done, 30); })) {
      assert.ok(Date.now() < until, `${name} was written`);
    }
    return Number(fs.readFileSync(file, "utf8"));
  };
  return { root, stateDir, write, service, waitFor };
}

const statusOf = ({ status, reason }) => [status, reason];

test("a change is planned, run, repeated exactly and checked after the fix", async (t) => {
  const { root, write, service } = await createProject(t);
  assert.equal((await service.affectedTests({})).status, "no_changes");

  write("src/add.js", "export const add = (a, b) => a - b;\n");
  const plan = await service.affectedTests({});
  assert.deepEqual(plan, {
    schema_version: 1, status: "ready", plan_id: plan.plan_id, base: "HEAD", scope: "working_tree", changed_files: 1, target_count: 2,
    targets: [
      { target: "src/add.test.js", reason: "matching_test_file" },
      { target: "src/total.test.js", reason: "reaches_changed_file", via: "src/total.test.js > src/sum.js > src/add.js" },
    ],
    gaps: [],
  });

  const run = await service.runTests({ plan_id: plan.plan_id, jobs: 2 });
  assert.deepEqual(statusOf(run), ["failed", undefined]);
  assert.deepEqual(run.counts, { passed: 1, failed: 2, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 });
  const [first] = run.failures;
  assert.deepEqual([first.test, first.path, first.line, first.kind, first.expected, first.actual], ["adds", "src/add.test.js", 4, "test", "3", "-1"]);
  assert.match(first.message, /-1 !== 3/);
  assert.ok(!first.message.includes(root), "the folder of the project is left out");

  const exact = await service.replayFailure({ replay_id: first.replay_id });
  assert.deepEqual([exact.status, exact.comparison, exact.replay_of], ["failed", "same_failure", first.replay_id]);
  assert.deepEqual(exact.counts, { passed: 1, failed: 1, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 }, "only the file of that failure");

  write("src/add.js", "export const add = (a, b) => a * b;\n");
  const refused = await service.replayFailure({ replay_id: first.replay_id });
  assert.deepEqual([refused.status, refused.reason, refused.changed, refused.run_id], ["error", "workspace_changed", ["src/add.js"], undefined]);
  const other = await service.replayFailure({ replay_id: first.replay_id, mode: "current" });
  assert.deepEqual([other.status, other.comparison, other.changed_since], ["failed", "different_failure", ["src/add.js"]]);

  write("src/add.js", FILES["src/add.js"]);
  const fixed = await service.replayFailure({ replay_id: first.replay_id, mode: "current" });
  assert.deepEqual([fixed.status, fixed.comparison], ["passed", "did_not_recur"]);
});

test("a plan is refused when files changed since, and nothing runs", async (t) => {
  const { write, service, root } = await createProject(t, { ...FILES, "src/add.test.js": `${FILES["src/add.test.js"]}import fs from "node:fs";\nfs.writeFileSync("ignored/ran", "1");\n`, "ignored/keep": "" });
  write("src/add.js", "export const add = (a, b) => b + a;\n");
  const plan = await service.affectedTests({ paths: ["src/add.js"], depth: 1 });
  write("new.txt", "an untracked file counts, too");
  const run = await service.runTests({ plan_id: plan.plan_id });
  assert.deepEqual([run.status, run.reason, run.changed], ["error", "stale_plan", ["new.txt"]]);
  assert.equal(fs.existsSync(path.join(root, "ignored/ran")), false);
});

test("a repeat in which the test did not run says nothing about the failure", async (t) => {
  const failing = 'import assert from "node:assert/strict";\nimport test, { describe } from "node:test";\ndescribe("group", () => { test("breaks", () => { assert.equal(1, 2); }); });\n';
  const { write, service } = await createProject(t, { ...FILES, "a.test.js": failing });
  const { failures: [{ replay_id, test: name }] } = await service.runTests({ targets: ["a.test.js"] });
  assert.equal(name, "group > breaks");
  for (const [text, status, comparison] of [
    [`import "./missing.js";\n${failing}`, "failed", "unclear"],
    [failing.replace('"breaks",', '"breaks", { skip: true },') + 'test("breaks", () => {});\n', "passed", "unclear"],
    [failing.replace('"breaks"', '"renamed"').replace("1, 2", "1, 1"), "passed", "unclear"],
    [failing.replace("1, 2", "1, 1"), "passed", "did_not_recur"],
  ]) {
    write("a.test.js", text);
    const replay = await service.replayFailure({ replay_id, mode: "current" });
    assert.deepEqual([replay.status, replay.comparison], [status, comparison], text);
  }
});

test("a repeat does not follow a folder that became a link out of the project", async (t) => {
  const failing = 'import test from "node:test";\ntest("fails", () => { throw new Error("no"); });\n';
  const { root, write, service } = await createProject(t, { ...FILES, "pkg/package.json": "{}", "pkg/a.test.mjs": failing });
  const { failures: [{ replay_id }] } = await service.runTests({ targets: ["pkg/a.test.mjs"] });
  write("../elsewhere/package.json", "{}");
  write("../elsewhere/a.test.mjs", `import fs from "node:fs";\nfs.writeFileSync("ran", "1");\n${failing}`);
  fs.rmSync(path.join(root, "pkg"), { recursive: true });
  fs.symlinkSync(path.join(root, "../elsewhere"), path.join(root, "pkg"), process.platform === "win32" ? "junction" : "dir");
  const outcome = await service.replayFailure({ replay_id, mode: "current" }).catch((error) => ({ status: "refused", detail: error.message }));
  assert.ok(["refused", "error"].includes(outcome.status), JSON.stringify(outcome));
  assert.equal(fs.existsSync(path.join(root, "../elsewhere/ran")), false, "nothing ran out there");
});

test("a file that changes while the plan is being made makes the plan stale", async (t) => {
  let project, looks = 0;
  const openGit = async (root) => {
    const repository = await openRepository(root);
    const { changedEntries } = repository;
    // Between the two looks at the working tree that a plan needs.
    repository.changedEntries = async (...args) => {
      const entries = await changedEntries.apply(repository, args);
      if ((looks += 1) === 1) project.write("src/late.test.js", passing("late"));
      return entries;
    };
    return repository;
  };
  project = await createProject(t, FILES, { openGit });
  project.write("src/add.js", "export const add = (a, b) => b + a;\n");
  const { plan_id } = await project.service.affectedTests({});
  assert.equal(looks, 2);
  const run = await project.service.runTests({ plan_id });
  assert.deepEqual([...statusOf(run), run.changed], ["error", "stale_plan", ["src/late.test.js"]]);
});

const hasCargo = (() => {
  try {
    return Boolean(programFile("cargo", commandEnvironment()));
  } catch {
    return false;
  }
})();

test("Cargo output that is too long to keep is no complete report", { skip: !hasCargo && "Cargo is not installed" }, async (t) => {
  const { service } = await createProject(t, {
    "Cargo.toml": '[package]\nname = "noisy"\nversion = "0.1.0"\nedition = "2021"\n[[test]]\nname = "a_loud"\nharness = false\n[[test]]\nname = "b_quiet"\n',
    ".gitignore": "target/\nCargo.lock\n",
    "src/lib.rs": "",
    // Says that it runs five tests, never says how they went, and then hides that behind 9 MiB of other text.
    "tests/a_loud.rs": 'fn main() { println!("running 5 tests"); let line = "x".repeat(1023); for _ in 0..9216 { println!("{line}"); } }\n',
    "tests/b_quiet.rs": "#[test]\nfn quiet() {}\n",
  });
  const run = await service.runTests({ targets: ["cargo:noisy"] });
  assert.deepEqual([...statusOf(run), run.counts.passed], ["incomplete", "report_invalid", 1]);
});

test("a file that changes during the run takes the green result away, and an ignored one does not", async (t) => {
  const writes = (target) => `import fs from "node:fs";\nimport test from "node:test";\ntest("writes", () => { fs.writeFileSync(${JSON.stringify(target)}, String(Math.random())); });\n`;
  const { service } = await createProject(t, { ...FILES, "a.test.js": writes("src/other.test.js"), "b.test.js": writes("ignored/log"), "ignored/log": "" });
  assert.deepEqual(statusOf(await service.runTests({ targets: ["b.test.js"] })), ["passed", undefined]);
  const run = await service.runTests({ targets: ["a.test.js"] });
  assert.deepEqual([run.status, run.reason, run.changed, run.counts.passed], ["incomplete", "workspace_changed", ["src/other.test.js"], 1]);
});

test("only a complete run with an executed test is green", async (t) => {
  const { service } = await createProject(t, {
    ...FILES,
    "empty.test.js": 'import "node:test";\n',
    "skipped.test.js": 'import test from "node:test";\ntest("later", { skip: true }, () => {});\n',
    "broken.test.js": 'import "node:test";\nimport "./missing.js";\n',
    "exit.test.js": 'import test from "node:test";\ntest("a", () => {});\nprocess.on("exit", () => { process.exitCode = 7; });\n',
    "todo.test.js": 'import test from "node:test";\ntest.todo("later");\n',
  });
  for (const name of ["empty.test.js", "skipped.test.js", "todo.test.js"]) {
    assert.deepEqual(statusOf(await service.runTests({ targets: [name] })), ["incomplete", "no_tests_executed"], name);
  }
  const covered = await service.runTests({ targets: ["empty.test.js", "src/other.test.js"] });
  assert.deepEqual([...statusOf(covered), covered.not_run, covered.counts.passed], ["incomplete", "no_tests_executed", ["empty.test.js"], 1], "a green neighbour hides nothing");
  const chosen = await service.runTests({ targets: ["skipped.test.js", "src/other.test.js"] });
  assert.deepEqual([...statusOf(chosen), chosen.only_skipped_tests], ["passed", undefined, ["skipped.test.js"]], "skipping is a choice of the test, but it is shown");
  const broken = await service.runTests({ targets: ["broken.test.js", "src/other.test.js"] });
  assert.deepEqual([broken.status, broken.counts.passed, broken.counts.setupFailed], ["failed", 1, 1]);
  assert.equal(broken.failures[0].kind, "file");
  assert.match(broken.failures[0].message, /missing\.js/);
  assert.equal((await service.runTests({ targets: ["exit.test.js"] })).status, "failed", "a passing test in a process that fails");
});

test("at the time limit the tests stop with all they started, and what was finished still counts", async (t) => {
  const { service, waitFor } = await createProject(t, {
    ...FILES,
    "ignored/keep": "",
    "a.test.js": passing("quick"),
    "b.test.js": 'import { spawn } from "node:child_process";\nimport fs from "node:fs";\nimport test from "node:test";\n' +
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\nfs.writeFileSync("ignored/pid", String(child.pid));\n' +
      'test("hangs", async () => { await new Promise(() => { setInterval(() => {}, 1000); }); });\n',
  });
  const run = await service.runTests({ targets: ["a.test.js", "b.test.js"], jobs: 1, timeout_sec: 4 });
  assert.deepEqual([run.status, run.reason, run.counts.passed, run.not_run], ["timeout", "time_limit", 1, ["b.test.js"]]);
  const pid = await waitFor("ignored/pid");
  for (const until = Date.now() + 10_000; isAlive(pid); await new Promise((done) => { setTimeout(done, 30); })) assert.ok(Date.now() < until, "the grandchild ended");
});

test("cancelling ends the run and frees the project, and a second run at the same time is refused", async (t) => {
  const { service, waitFor, stateDir, root } = await createProject(t, {
    ...FILES,
    "ignored/keep": "",
    "slow.test.js": 'import fs from "node:fs";\nimport test from "node:test";\ntest("slow", async () => {\n  fs.writeFileSync("ignored/pid", String(process.pid));\n  await new Promise((done) => { setTimeout(done, 60000); });\n});\n',
  });
  const stop = new AbortController();
  const running = service.runTests({ targets: ["slow.test.js"] }, { signal: stop.signal });
  await waitFor("ignored/pid");
  assert.deepEqual(statusOf(await service.runTests({ targets: ["src/other.test.js"] })), ["blocked", "run_in_progress"]);
  stop.abort();
  assert.deepEqual(statusOf(await running), ["cancelled", "cancelled"]);
  const { key } = createStore({ stateDir, root });
  const slot = await takeSlot({ lockDir: path.join(stateDir, "locks"), slotDir: path.join(stateDir, "locks", "tests", key), max: 1, callId: "probe", info: {} });
  assert.equal(typeof slot.release, "function", "the project is free again");
  slot.release();
});

test("read-only connections and closed gates start nothing", async (t) => {
  for (const [name, options] of Object.entries({
    "read-only": { isReadOnly: () => true }, delete: { config: { approvalGates: { delete: "deny" } } }, broken: { config: { approvalGates: "yes" } },
  })) {
    const { service, root } = await createProject(t, { ...FILES, "ignored/keep": "", "a.test.js": 'import fs from "node:fs";\nimport "node:test";\nfs.writeFileSync("ignored/ran", "1");\n' }, options);
    assert.deepEqual(statusOf(await service.runTests({ targets: ["a.test.js"] })), ["blocked", "not_allowed"], name);
    assert.equal(fs.existsSync(path.join(root, "ignored/ran")), false, name);
    assert.equal((await service.affectedTests({})).status, "no_changes", `${name}: planning still works`);
  }
});

test("only real tests of the project can be named", async (t) => {
  const { service } = await createProject(t);
  for (const name of ["src/add.js", "src/nope.test.js", "../outside.test.js", "--eval=1", "src", "C:/Windows/a.test.js", "cargo:nope", "cargo:--help"]) {
    await assert.rejects(service.runTests({ targets: [name] }), /is not a test file|No package is called/, name);
  }
  for (const args of [{}, { targets: ["src/add.test.js"], plan_id: "plan_000000000000" }]) await assert.rejects(service.runTests(args), /exactly one/);
});

test("many failures come in pages, and the counts stay right", async (t) => {
  const { service } = await createProject(t, {
    ...FILES, "many.test.js": 'import test from "node:test";\nfor (let i = 0; i < 12; i += 1) test(`case ${i}`, () => { throw new Error(`boom ${i} ${"x".repeat(5000)}`); });\n',
  });
  const run = await service.runTests({ targets: ["many.test.js"] });
  assert.deepEqual([run.counts.failed, run.failures.length, run.omitted_failures, run.next_offset], [12, 5, 7, 5]);
  assert.ok(JSON.stringify(run).length < 12_000);
  const names = run.failures.map((failure) => failure.test);
  for (let { next_offset: offset } = run; offset !== undefined;) {
    const page = await service.runTests({ run_id: run.run_id, offset });
    names.push(...page.failures.map((failure) => failure.test));
    offset = page.next_offset;
  }
  assert.deepEqual(names, Array.from({ length: 12 }, (_, i) => `case ${i}`));
});

test("tests see no keys, and keys in their output are masked", async (t) => {
  const { service } = await createProject(t, {
    ...FILES, "output.test.js": 'import test from "node:test";\ntest("env", () => { throw new Error(`${process.env.HUB_TEST_SECRET_KEY ?? "none"} sk-ant-${"a1B2".repeat(12)}`); });\n',
  });
  process.env.HUB_TEST_SECRET_KEY = "visible";
  t.after(() => { delete process.env.HUB_TEST_SECRET_KEY; });
  const { failures: [{ message }] } = await service.runTests({ targets: ["output.test.js"] });
  assert.match(message, /^none /);
  assert.doesNotMatch(message, /a1B2a1B2/);
});

test("a plan says what it could not judge, and does not name private files", async (t) => {
  const { service, write } = await createProject(t);
  write("package.json", '{"type":"module","scripts":{"test":"node --test --import ./setup.js"}}');
  write("src/alone.js", "export const alone = 1;\n");
  write("notes.md", "text");
  write(".env", "SECRET=1");
  const plan = await service.affectedTests({});
  assert.equal(plan.status, "no_matches");
  assert.deepEqual(plan.gaps, [
    { reason: "package_changed", path: "package.json" }, { reason: "no_test_found", path: "src/alone.js" }, { reason: "private_or_ignored", count: 1 },
  ]);
  assert.deepEqual([plan.untested, plan.fallback], [["notes.md"], ["npm test"]]);
  assert.doesNotMatch(JSON.stringify(plan), /\.env/);
  assert.deepEqual(statusOf(await service.runTests({ plan_id: plan.plan_id })), ["incomplete", "no_tests_executed"]);
});

test("a branch is compared with where it left its base, and only without uncommitted changes", async (t) => {
  const { service, write, root } = await createProject(t);
  git(root, "switch", "-c", "feature");
  write("src/add.js", "export const add = (a, b) => b + a;\n");
  await assert.rejects(service.affectedTests({ scope: "branch", base: "main" }), /uncommitted changes/);
  git(root, "commit", "-am", "second");
  const plan = await service.affectedTests({ scope: "branch", base: "main" });
  assert.deepEqual([plan.status, plan.changed_files, plan.targets[0].target], ["ready", 1, "src/add.test.js"]);
  assert.equal((await service.affectedTests({})).status, "no_changes");
  await assert.rejects(service.affectedTests({ scope: "branch" }), /needs base/);
  await assert.rejects(service.affectedTests({ base: "no-such-branch" }), /Unknown git base/);
});

test("without a Git repository named tests run, but cannot be repeated exactly", async (t) => {
  const { service } = await createProject(t, { ...FILES, "fails.test.js": 'import test from "node:test";\ntest("no", () => { throw new Error("no"); });\n' }, { isRepository: false });
  await assert.rejects(service.affectedTests({}), /Not a git repository/);
  const run = await service.runTests({ targets: ["fails.test.js"] });
  assert.deepEqual([run.status, run.gaps], ["failed", [{ reason: "changes_not_checked" }]]);
  assert.deepEqual(statusOf(await service.replayFailure({ replay_id: run.failures[0].replay_id })), ["error", "not_repeatable"]);
  assert.equal((await service.replayFailure({ replay_id: run.failures[0].replay_id, mode: "current" })).comparison, "same_failure");
});

test("an ID works for another connection in the same project, and in no other project", async (t) => {
  const first = await createProject(t), second = await createProject(t);
  first.write("src/add.js", "export const add = () => 0;\n");
  const plan = await first.service.affectedTests({});
  const shared = (project) => createTesting({ stateDir: first.stateDir, config: {}, withProject: (use) => use({ root: project.root, files: new Set(), readText: () => null }) });
  assert.equal((await shared(first).runTests({ plan_id: plan.plan_id })).status, "failed");
  await assert.rejects(shared(second).runTests({ plan_id: plan.plan_id }), /not known in this project/);
});

test("compareFailure needs a watched test unless the failure was about the file", () => {
  const original = (kind) => ({ test: "a.test.js", path: "a.test.js", kind, message: "boom" });
  const run = (status, watchedRan = false) => ({ status, failures: [], parts: [{ watchedRan }] });
  for (const status of ["passed", "failed"]) {
    assert.equal(compareFailure(original("test"), run(status)), "unclear", `test ${status}`);
    assert.equal(compareFailure(original("file"), run(status)), "did_not_recur", `file ${status}`);
  }
  assert.equal(compareFailure(original("file"), run("timeout")), "unclear");
  assert.equal(compareFailure(original("test"), run("passed", true)), "did_not_recur");
});
