import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspace, workspacesPath } from "./store.js";
import { askWorkspaces, formatWorkspaceAnswers } from "./run.js";

const root = mkdtempSync(join(tmpdir(), "hub-workspaces-run-"));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
let serial = 0;

function tempDir(prefix = "project") {
  serial += 1;
  const dir = join(root, `${prefix}-${serial}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}

function stateDir() {
  serial += 1;
  const dir = join(root, `state-${serial}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const BASE_CONFIG = { agents: {} };

async function save(state, name, dir, settings = {}) {
  await saveWorkspace(state, name, { path: dir, settings }, { config: BASE_CONFIG });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not reached before the deadline");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("runs in the order asked, at most parallel at once, deduplicated, each with its own config and folder", async () => {
  const state = stateDir();
  const dirs = { a: tempDir("a"), b: tempDir("b"), c: tempDir("c") };
  await save(state, "a", dirs.a, { helperTools: ["find_files"] });
  await save(state, "b", dirs.b, { helperTools: ["text_search"] });
  await save(state, "c", dirs.c, { helperTools: "all" });

  const calls = [];
  const byDir = new Map(Object.entries(dirs).map(([name, dir]) => [dir, name]));
  const fake = (config, agentName, options) => {
    const name = byDir.get(options.cwd);
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    calls.push({ name, agentName, config, options, resolve });
    return promise;
  };
  const progress = [];
  const pending = askWorkspaces(BASE_CONFIG, ["c", "a", "b", "a"], "fake", {
    prompt: "question", parallel: 2, ask: fake, stateDir: state, onAnswer: (entry) => progress.push(entry.name),
  });
  await waitFor(() => calls.length === 2);
  assert.deepEqual(calls.map((call) => call.name), ["c", "a"]);
  assert.equal(calls[0].agentName, "fake");
  assert.equal(calls[0].options.prompt, "question");
  assert.equal(calls[0].options.readOnly, true);
  assert.equal(calls[0].config.helperTools, "all");
  assert.deepEqual(calls[1].config.helperTools, ["find_files"]);

  calls[1].resolve("answer a");
  await waitFor(() => calls.length === 3);
  assert.deepEqual(calls.map((call) => call.name), ["c", "a", "b"]);
  assert.deepEqual(calls[2].config.helperTools, ["text_search"]);
  calls[2].resolve("answer b");
  calls[0].resolve("answer c");
  const results = await pending;
  assert.deepEqual(results, [
    { name: "c", path: dirs.c, answer: "answer c" },
    { name: "a", path: dirs.a, answer: "answer a" },
    { name: "b", path: dirs.b, answer: "answer b" },
  ]);
  assert.deepEqual(progress.sort(), ["a", "b", "c"]);
  assert.equal(calls.some((call) => call.name === "a" && call !== calls[1]), false, "no workspace name runs twice");
});

test("one failure does not stop the others; unknown names and broken files become entry errors", async () => {
  const state = stateDir();
  const dirs = { a: tempDir("a"), b: tempDir("b") };
  await save(state, "a", dirs.a);
  await save(state, "b", dirs.b);

  const seen = [];
  const results = await askWorkspaces(BASE_CONFIG, ["a", "missing", "b"], "fake", {
    prompt: "q", parallel: 1, stateDir: state, readOnly: false,
    ask: async (config, agent, options) => {
      seen.push(options.cwd);
      assert.equal(options.readOnly, false);
      if (options.cwd === dirs.a) throw new Error("boom");
      return "ok";
    },
  });
  assert.deepEqual(seen, [dirs.a, dirs.b]);
  assert.equal(results[0].name, "a");
  assert.equal(results[0].path, dirs.a);
  assert.equal(results[0].error, "boom");
  assert.equal(results[0].answer, undefined);
  assert.equal(results[1].name, "missing");
  assert.match(results[1].error, /Unknown workspace/);
  assert.equal(results[1].path, undefined);
  assert.deepEqual(results[2], { name: "b", path: dirs.b, answer: "ok" });

  const brokenState = stateDir();
  mkdirSync(join(brokenState, "local"), { recursive: true });
  writeFileSync(workspacesPath(brokenState), "{ nope");
  let called = false;
  const broken = await askWorkspaces(BASE_CONFIG, ["a"], "fake", {
    prompt: "q", stateDir: brokenState, ask: async () => { called = true; return "x"; },
  });
  assert.equal(called, false);
  assert.match(broken[0].error, /could not be read/);
});

test("abort stops running and unstarted calls", async () => {
  const state = stateDir();
  const dirs = { a: tempDir("a"), b: tempDir("b"), c: tempDir("c") };
  for (const name of ["a", "b", "c"]) await save(state, name, dirs[name]);
  const controller = new AbortController();
  const started = [];
  const fake = (config, agent, options) => {
    started.push(options.cwd);
    return new Promise(() => {});
  };
  const pending = askWorkspaces(BASE_CONFIG, ["a", "b", "c"], "fake", {
    prompt: "q", parallel: 2, stateDir: state, signal: controller.signal, ask: fake,
  });
  await waitFor(() => started.length === 2);
  controller.abort();
  const results = await pending;
  assert.equal(started.length, 2, "no new call starts after abort");
  assert.equal(results.length, 3);
  assert.ok(results.every((entry) => /cancel/i.test(entry.error)), JSON.stringify(results));
  assert.deepEqual(results.map((entry) => entry.name), ["a", "b", "c"]);
  assert.ok(results.some((entry) => entry.error === "cancelled before it started"));
});

test("formatWorkspaceAnswers prints answers first and uses marked sections", () => {
  const text = formatWorkspaceAnswers([
    { name: "a", path: "/a", error: "boom" },
    { name: "b", path: "/b", answer: "  good answer  " },
    { name: "c", path: "/c", answer: "   " },
  ]);
  assert.match(text, /^Workspaces: 2 of 3 answered\./);
  assert.match(text, /--- \[agent-hub [0-9a-f]+\] b \(\/b\) ---/);
  assert.match(text, /good answer/);
  assert.match(text, /\(empty answer\)/);
  assert.match(text, /No answer: boom/);
  assert.ok(text.indexOf("b (/b)") < text.indexOf("a (/a)"), "answers come before failures");
  assert.doesNotMatch(text, /  good answer  /);
});

test("a broken workspace below the folder stops a run that may edit, and not one that only reads", async () => {
  const state = stateDir(), parent = tempDir("parent"), below = join(parent, "below");
  mkdirSync(below);
  await save(state, "parent", parent);
  const saved = JSON.parse(readFileSync(workspacesPath(state), "utf8"));
  saved.workspaces.below = { path: below, settings: { approvalGates: "broken" } };
  writeFileSync(workspacesPath(state), JSON.stringify(saved));
  const ask = async () => "answer";
  const run = async (readOnly) => (await askWorkspaces(BASE_CONFIG, ["parent"], "fake", { prompt: "question", ask, stateDir: state, readOnly }))[0];
  assert.equal((await run(true)).answer, "answer");
  assert.match((await run(false)).error, /below/);
});
