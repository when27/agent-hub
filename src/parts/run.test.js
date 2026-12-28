import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { git, listFiles, refusal, writeFiles } from "../../dev/parts-fixture.js";
import { finding, handoff, lastQuestion as question, news, pretendRuns, result } from "../../dev/pretend-helpers.js";
import { RunDriver, describeRun, readChain } from "./run.js";
import { readRun } from "./store.js";

const { setUp, begin, drivers } = pretendRuns("parts-run-");

test("three parts, one conflict and one bug go through the chain and land as uncommitted changes", async () => {
  const place = setUp({
    commands: { testCommand: "npm test" },
    test: ({ read }) => (read("app.txt").includes("<<<<") ? "markers" : read("broken.txt") ?? ""),
    play: {
      "implementor api": ({ write, call }) => { write("app.txt", "api\n"); write("api.txt", call.count === 1 ? "bug\n" : "fixed\n"); return result({ summary: "built the api" }); },
      "implementor web": ({ write }) => { write("app.txt", "web\n"); return result(); },
      "auditor api": ({ read, prompt }) => {
        assert.match(prompt, /build the api/);
        return handoff(read("api.txt") === "bug\n" ? [finding("blocking", "there is a bug"), finding("nit", "a name")] : []);
      },
      "merger merged": ({ read, write, prompt }) => {
        assert.match(prompt, /"app\.txt"/);
        assert.match(read("app.txt"), /<<<<<<<[^]*>>>>>>>/);
        write("app.txt", "api\nweb\n");
        return result();
      },
    },
  });
  const { driver, runDir } = await begin(place, { api: "build the api", web: "build the web page", docs: "write docs" });
  assert.equal(await news(driver), "ready");
  const roles = place.calls.map(({ role, place: where }) => `${role} ${where}`).sort();
  assert.deepEqual(roles, [
    "auditor api", "auditor api", "auditor docs", "auditor merged", "auditor web", "debloater merged",
    "implementor api", "implementor api", "implementor docs", "implementor web", "merger merged",
  ]);
  assert.deepEqual(place.commands, Array(4).fill("npm test"), "the untouched project and every merge");
  assert.deepEqual(listFiles(place.project), { "app.txt": "one\n" }, "nothing is in the project yet");
  const report = await describeRun(runDir);
  assert.equal(report.parts.api, "merged: built the api Then: built the api");
  assert.equal(report.files, "api.txt, app.txt, docs.txt");
  assert.deepEqual(await driver.land(), { outcome: "landed", files: (await driver.land()).files, isReviewed: true, notReviewed: [] });
  assert.deepEqual(listFiles(place.project), { "api.txt": "fixed\n", "app.txt": "api\nweb\n", "docs.txt": "docs is built\n" });
  assert.equal(git(place.project, "log", "--oneline").trim().split("\n").length, 1, "nothing is committed");
  await driver.end({ discard: false });
  assert.equal(fs.existsSync(runDir), false);
});

test("without a saved test command the merger tests, and a part that is merged exactly needs none", async () => {
  const place = setUp({ play: { implementor: ({ write, place: name }) => { write(`${name}.txt`, name); return result({ commands: [{ command: "npm test", exitCode: 0 }] }); } } });
  const { driver, runDir } = await begin(place, { a: "a", b: "b" });
  assert.equal(await news(driver), "ready");
  assert.equal(place.calls.filter(({ role }) => role === "merger").length, 1, "only the second merge is something new");
  assert.deepEqual(place.commands, []);
  assert.deepEqual(readRun(runDir).settled.map(({ commands }) => commands), [[{ command: "npm test", exitCode: 0 }], [{ command: "npm test", exitCode: 0 }]]);
});

test("a merger that reports no test is asked for one, and one that reports a failed test is not believed", async () => {
  const reports = [[], [{ command: "npm test", exitCode: 1 }], [{ command: "npm test", exitCode: 0 }]];
  const place = setUp({ play: { merger: ({ call, prompt }) => {
    if (call.count === 2) assert.match(prompt, /No test was reported/);
    if (call.count === 3) assert.match(prompt, /npm test \(exit code 1\)/);
    return result({ commands: reports[call.count - 1] });
  } } });
  const { driver } = await begin(place, { a: "a" });
  assert.equal(await news(driver), "ready");
  assert.equal(place.calls.filter(({ role }) => role === "merger").length, 3);
});

test("a merger that reports no test three times is not merged untested until the architect says so", async () => {
  const place = setUp({ play: { merger: () => result({ commands: [] }) } });
  const { driver, runDir } = await begin(place, { a: "a" });
  assert.equal(await news(driver), "asking");
  assert.equal(place.calls.filter(({ role }) => role === "merger").length, 3);
  assert.equal(readRun(runDir).settled.length, 0, "nothing was merged without a test");
  const asked = question(driver);
  assert.equal(asked.place, "merge");
  assert.match(asked.text, /No test was reported/);
  driver.answer({ 1: "accept" });
  assert.equal(await news(driver), "ready");
  assert.match(readRun(runDir).settled[0].untested, /architect took it/);
});

test("an answer without a valid block is asked for once more, and then the architect is asked", async () => {
  const place = setUp({ play: {
    "implementor a": ({ write, call, prompt }) => {
      if (call.count === 1) { write("a.txt", "a"); return "All done, everything works!"; }
      assert.match(prompt, /could not be read[^]*everything works!/);
      return result();
    },
    "implementor b": () => "I am sorry, I cannot do this.",
  } });
  const { driver } = await begin(place, { a: "a", b: "b" });
  await news(driver);
  assert.equal(question(driver).place, "b");
  assert.match(question(driver).text, /worker-agent gave no usable result[^]*I cannot do this/);
  assert.equal(place.calls.filter((call) => call.role === "implementor" && call.place === "b").length, 2);
  await driver.drop("b");
  assert.equal(await news(driver), "ready");
  assert.equal(driver.chain.calls, 7, "the second questions count too");
});

test("a question reaches the architect while other parts go on, and its answer reaches the helper", async () => {
  let finishB;
  const slow = new Promise((resolve) => { finishB = resolve; });
  const place = setUp({ play: {
    "implementor a": ({ write, call, prompt }) => {
      if (call.count === 1) return result({ status: "stuck", question: "Which port?" });
      assert.match(prompt, /instruction from the architect[^]*Take 81/);
      write("a.txt", "81");
      return result();
    },
    "implementor b": async ({ write }) => { await slow; write("b.txt", "b"); return result(); },
  } });
  const { driver, runDir } = await begin(place, { a: "a", b: "b" });
  assert.equal(await news(driver), "working");
  const { questions } = await describeRun(runDir);
  assert.deepEqual([questions[0].number, questions[0].about, questions[0].question], ["1", "a", "Which port?"]);
  assert.throws(() => driver.answer({ 1: "Take 81", 2: "no such question" }), refusal("no_question"));
  assert.equal(driver.chain.questions[0].answer, null, "one wrong answer and none counts");
  driver.answer({ 1: "Take 81" });
  const waiting = news(driver);
  finishB();
  assert.equal(await waiting, "ready");
  assert.throws(() => driver.answer({ 1: "Take 82" }), refusal("answered"));
});

test("a worker that says it is done but changed nothing is not believed", async () => {
  const place = setUp({ play: { implementor: ({ write, call }) => { if (call.count > 1) write("a.txt", "a"); return result({ summary: "all good" }); } } });
  const { driver } = await begin(place, { a: "a" });
  assert.equal(await news(driver), "asking");
  assert.match(question(driver).text, /nothing changed in its copy[^]*all good/);
  driver.answer({ 1: "again" });
  assert.equal(await news(driver), "ready");
});

test("a helper that is busy is asked again for a while, and any other failure is a question at once", async () => {
  const busy = () => { throw Object.assign(new Error("6 hub calls are already running"), { code: "busy" }); };
  const place = setUp({ play: { implementor: ({ write, call }) => { if (call.count < 4) busy(); write("a.txt", "a"); return result(); } } });
  const { driver } = await begin(place, { a: "a" });
  assert.equal(await news(driver), "ready");
  assert.equal(driver.chain.calls, 4, "work, audit, merger, debloat: waiting for a place is no call");
  const never = setUp({ play: { implementor: busy, auditor: busy }, retryForMs: 60 });
  const waiting = await begin(never, { a: "a" });
  assert.equal(await news(waiting.driver), "asking");
  assert.match(question(waiting.driver).text, /already running/);
  const refused = setUp({ play: { implementor: () => { throw Object.assign(new Error("This role may not edit."), { code: "policy_denied" }); } } });
  const { driver: denied } = await begin(refused, { a: "a" });
  assert.equal(await news(denied), "asking");
  assert.equal(refused.calls.length, 1);
});

test("what the project's commands change is put back, and packages are installed only when their list changed", async () => {
  const place = setUp({
    files: { "app.txt": "one\n", "package.json": "{}\n", ".gitignore": "node_modules/\n" },
    commands: { prepareCommand: "npm ci", testCommand: "npm test" },
    test: ({ folder, command }) => {
      if (command === "npm ci") writeFiles(folder, { "node_modules/x.js": "x", "package.json": "{ }\n" });
      else writeFiles(folder, { "report.xml": "junk", "app.txt": null });
      return fs.existsSync(path.join(folder, "node_modules/x.js")) ? "" : "nothing is installed";
    },
    play: { "implementor c": ({ write }) => { write("package.json", '{"dependencies":{}}\n'); return result(); } },
  });
  const { driver, runDir, merged } = await begin(place, { a: "a", b: "b", c: "c" }, { workers: 1 });
  assert.equal(await news(driver), "ready");
  assert.deepEqual(place.commands, ["npm ci", "npm test", "npm test", "npm test", "npm ci", "npm test"]);
  assert.deepEqual(Object.keys(listFiles(merged)), [".gitignore", "a.txt", "app.txt", "b.txt", "node_modules/x.js", "package.json"]);
  const { notes } = await describeRun(runDir);
  assert.deepEqual(notes.map((note) => note.replace(/^`(.*?)`.*: /, "$1: ")), ["npm ci: package.json.", "npm test: app.txt, report.xml."], "said once, not at every merge");
  assert.deepEqual((await driver.land()).files.map((file) => file.path), ["a.txt", "b.txt", "package.json"]);
});

test("tests that fail go to the merger and then back to the worker, with the report", async () => {
  const place = setUp({
    commands: { testCommand: "npm test" }, test: ({ read }) => (read("a.txt") === "bad" ? "a.txt is bad" : ""),
    play: {
      implementor: ({ write, call, prompt }) => {
        if (call.count === 2) assert.match(prompt, /sent back[^]*It has to say good/);
        write("a.txt", call.count === 1 ? "bad" : "good");
        return result();
      },
      merger: ({ prompt }) => { assert.match(prompt, /a\.txt is bad/); return result({ status: "part_wrong", summary: "It has to say good." }); },
    },
  });
  const { driver, merged } = await begin(place, { a: "a" });
  assert.equal(await news(driver), "ready");
  assert.equal(fs.readFileSync(path.join(merged, "a.txt"), "utf8"), "good");
  assert.equal(place.calls.filter(({ role, place: where }) => role === "auditor" && where === "merged").length, 1, "nobody had audited the change");
});

test("changes of the user during the run are tested on top before anything lands", async () => {
  const place = setUp({ commands: { testCommand: "npm test" }, test: ({ read }) => (read("mine.txt") === "wrong" ? "mine.txt is wrong" : "") });
  const { driver } = await begin(place, { a: "a" });
  await assert.rejects(driver.land(), refusal("not_ready"));
  assert.equal(await news(driver), "ready");
  writeFiles(place.project, { "mine.txt": "wrong" });
  assert.equal((await driver.land()).outcome, "merge");
  assert.equal(fs.existsSync(path.join(place.project, "a.txt")), false);
  assert.equal(await news(driver), "asking", "the merger cannot solve it");
  driver.answer({ 1: "back" });
  assert.equal(await news(driver), "ready");
  writeFiles(place.project, { "mine.txt": "right" });
  assert.equal((await driver.land()).outcome, "merge");
  assert.equal(await news(driver), "ready");
  assert.equal((await driver.land()).outcome, "landed");
  assert.deepEqual(listFiles(place.project), { "a.txt": "a is built\n", "app.txt": "one\n", "mine.txt": "right" });
});

test("the architect's picks are applied, and a failure keeps the version before them", async () => {
  for (const isGood of [true, false]) {
    const place = setUp({
      commands: { testCommand: "npm test" }, test: ({ read }) => (read("a.txt") === "shorter, broken" ? "broken" : ""),
      play: {
        debloater: () => handoff([finding("minor", "too long"), finding("nit", "a name")]),
        merger: ({ prompt, write }) => {
          assert.match(prompt, /2\. \[nit\] app\.txt:1: a name/);
          assert.doesNotMatch(prompt, /too long/);
          write("a.txt", isGood ? "shorter" : "shorter, broken");
          return result();
        },
      },
    });
    const { driver, runDir, merged } = await begin(place, { a: "a" });
    assert.equal(await news(driver), "ready");
    assert.match((await describeRun(runDir)).simplifications, /^1\. \[minor\] app\.txt:1: too long[^]*\n2\. \[nit\]/);
    driver.apply([2]);
    assert.equal(await news(driver), "ready");
    assert.equal(fs.readFileSync(path.join(merged, "a.txt"), "utf8"), isGood ? "shorter" : "a is built\n");
    assert.equal(driver.chain.notes.length, isGood ? 0 : 1);
  }
});

test("only one hub drives a run, pausing stops the helpers, and another can take over after the first is gone", async () => {
  let stopped = 0;
  const forever = ({ options: { signal }, write }) => new Promise((resolve, reject) => {
    write("half.txt", "half");
    signal.addEventListener("abort", () => { stopped += 1; reject(signal.reason); }, { once: true });
  });
  const place = setUp({ play: { implementor: (given) => (given.call.count === 1 ? forever(given) : (assert.match(given.prompt, /stopped halfway/), result())) } });
  const { driver, runDir } = await begin(place, { a: "a", b: "b" });
  await assert.rejects(RunDriver.open(runDir, place.services), refusal("other_chat", /Another chat/));
  driver.go();
  const waiting = new AbortController();
  const wait = driver.waitForNews(waiting.signal);
  assert.match(driver.status(), /a: work.* \| b: work/);
  assert.equal((await describeRun(runDir)).parts.a, "being built", "anybody may look");
  waiting.abort();
  await assert.rejects(wait, refusal("paused"));
  assert.equal(stopped, 2);
  assert.deepEqual(readChain(runDir).chain.running, {});
  driver.close();
  const next = await RunDriver.open(runDir, place.services);
  drivers.add(next);
  assert.equal(await news(next), "ready", "it goes on where it was");
});

test("a part can be dropped while its helper works, and a run with work in it is only deleted on purpose", async () => {
  let isStopped = false;
  const place = setUp({ play: { "implementor a": ({ options: { signal } }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { isStopped = true; reject(signal.reason); }, { once: true });
  }) } });
  const { driver, runDir } = await begin(place, { a: "a", b: "b" });
  driver.go();
  await driver.drop("a");
  assert.equal(isStopped, true);
  assert.equal(await news(driver), "ready");
  await assert.rejects(driver.drop("b"), refusal("part_settled", /is merged/));
  await assert.rejects(driver.end({ discard: false }), refusal("not_landed", /b \(merged, but never landed\)/));
  assert.equal(await news(driver), "ready", "the refusal changed nothing");
  await driver.end({ discard: true });
  assert.equal(fs.existsSync(runDir), false);
});

test("when the state cannot be saved, everything stops and what is on the disk stays right", async () => {
  const place = setUp();
  const { driver, runDir } = await begin(place, { a: "a" });
  const real = fs.renameSync;
  const saves = mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith("chain.json") && place.calls.length) throw Object.assign(new Error("ENOSPC: the disk is full"), { code: "ENOSPC" });
    return real(from, to);
  });
  await assert.rejects(news(driver), /the disk is full/);
  saves.mock.restore();
  driver.close();
  const next = await RunDriver.open(runDir, place.services);
  drivers.add(next);
  assert.equal(await news(next), "ready");
});

test("the notes and the worker prompt name sparse files and inner repositories", async () => {
  const place = setUp({
    files: { "app.txt": "one\n", "b/c.txt": "hidden\n" },
    play: { "implementor api": ({ prompt, write }) => {
      assert.match(prompt, /ordinary files, and git commands here see one project/);
      assert.match(prompt, /1 file[^]*skip-worktree[^]*folders: b/);
      write("api.txt", "api\n");
      return result();
    } },
  });
  git(place.project, "update-index", "--skip-worktree", "b/c.txt");
  fs.rmSync(path.join(place.project, "b"), { recursive: true, force: true });
  const inner = path.join(place.project, "inner");
  fs.mkdirSync(inner);
  git(inner, "init", "-q", "-b", "main");
  writeFiles(inner, { "x.txt": "x\n" });
  git(inner, "add", "-A");
  git(inner, "commit", "-q", "-m", "inner first");
  const { driver, parts } = await begin(place, { api: "a" });
  assert.equal(await news(driver), "ready");
  const notes = driver.chain.notes.join("\n");
  assert.match(notes, /Git keeps 1 file out of the copies \(skip-worktree\)[^]*folders: b/);
  assert.equal(listFiles(parts.api)["b/c.txt"], undefined);
  assert.equal(listFiles(parts.api)["inner/x.txt"], "x\n");
  assert.equal(fs.existsSync(path.join(parts.api, "inner", ".git")), false);
});
