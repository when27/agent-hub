import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareWays,
  credentialsOnlyPatch,
  FIXTURE_COMMIT,
  isWorkFile,
  judgeAnswer,
  linkNodeModules,
  pairedRuns,
  parseEvents,
  parseOptions,
  plantBug,
  prepareJudgeFolder,
  prepareRepository,
  promptForTask,
  removeEntry,
  removeNodeModulesLink,
  removeWorkFolder,
  restoreOriginalFile,
  restoreWorkFolder,
  rotatedWays,
  runFailure,
  runGit,
  summarizeRuns,
  unexpectedLookupTools,
  verifyRepository,
  WAYS,
  wayArgs,
} from "./benchmark-tasks.js";
import { HUB_ROOT, loadConfig } from "../src/config.js";

function tempFolder(t, prefix) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeEntry(folder));
  return folder;
}

test("parseEvents uses totalTokens from each step_end", () => {
  const stdout = [
    JSON.stringify({
      type: "status", phase: "step_end",
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 160, cacheReadTokens: 50 },
    }),
    JSON.stringify({ type: "tool_call", tool: "mcp__agent-hub__hybrid_search" }),
    "this line is broken {",
    JSON.stringify({ type: "tool_call", tool: "grep" }),
    JSON.stringify({ type: "status", phase: "step_end", usage: { inputTokens: 20, outputTokens: 5 } }),
    JSON.stringify({ type: "final", reason: { kind: "completed" }, text: "the answer" }),
  ].join("\r\n");
  const events = parseEvents(stdout);
  assert.equal(events.inputTokens, 120);
  assert.equal(events.cachedTokens, 50);
  assert.equal(events.outputTokens, 15);
  assert.equal(events.totalTokens, 185);
  assert.equal(events.toolCalls, 2);
  assert.deepEqual(events.toolNames, ["mcp__agent-hub__hybrid_search", "grep"]);
  assert.equal(events.requests, 2);
  assert.equal(events.firstRequestTokens, 150);
  assert.equal(events.hasFinal, true);
  assert.equal(events.finalText, "the answer");
  assert.equal(events.finalReason, "completed");
});

test("parseEvents falls back to the token sum when totalTokens is missing", () => {
  const events = parseEvents(JSON.stringify({
    type: "status", phase: "step_end",
    usage: { inputTokens: 20, cacheReadTokens: 5, outputTokens: 7 },
  }));
  assert.equal(events.totalTokens, 32);
  assert.equal(events.firstRequestTokens, 25);
});

test("parseEvents saves the first step_end request size only once", () => {
  const events = parseEvents([
    JSON.stringify({ type: "status", phase: "step_end", usage: { inputTokens: 100, cacheReadTokens: 50 } }),
    JSON.stringify({ type: "status", phase: "step_end", usage: { inputTokens: 20, cacheReadTokens: 80 } }),
  ].join("\n"));
  assert.equal(events.requests, 2);
  assert.equal(events.firstRequestTokens, 150);
});

test("parseEvents ignores broken lines and reports a missing final event", () => {
  const events = parseEvents([
    "{not json",
    '"just a string"',
    "",
    JSON.stringify({ type: "tool_call", tool: "read_file" }),
  ].join("\n"));
  assert.equal(events.toolCalls, 1);
  assert.equal(events.hasFinal, false);
  assert.equal(events.finalText, null);
});

test("parseEvents classifies test calls, git failures, reads and usage", () => {
  const events = parseEvents([
    { type: "status", phase: "step_start" },
    { type: "tool_call", callId: "t1", tool: "pwsh", input: { command: "node --test --test-isolation=none src/a.test.js" } },
    { type: "tool_result", callId: "t1", status: "ok", result: "ℹ pass 14\nℹ fail 0" },
    { type: "tool_call", callId: "t2", tool: "bash", input: { command: "npm test" } },
    { type: "tool_result", callId: "t2", status: "error", result: "Error: spawn EPERM\n[exit code: 1]" },
    { type: "tool_call", callId: "t3", tool: "bash", input: { command: "npm run test" } },
    { type: "tool_result", callId: "t3", status: "ok", result: "# pass 2\n# fail 1" },
    { type: "tool_call", callId: "t4", tool: "pwsh", input: { command: "node --test src/x.test.js" } },
    { type: "tool_result", callId: "t4", status: "error", result: "boom [exit code: 2]" },
    { type: "tool_call", callId: "t5", tool: "pwsh", input: { command: "node --test src/y.test.js" } },
    { type: "tool_result", callId: "t5", status: "ok", result: "nothing useful" },
    { type: "tool_call", callId: "t6", tool: "bash", input: { command: "node --test-reporter=tap scripts/report.js" } },
    { type: "tool_call", callId: "g1", tool: "pwsh", input: { command: "git status --short" } },
    { type: "tool_result", callId: "g1", status: "error", result: "fatal: not a git repository (or any of the parent directories): .git" },
    { type: "tool_call", callId: "g2", tool: "bash", input: { command: "git log -1" } },
    { type: "tool_result", callId: "g2", status: "ok", result: "commit abc" },
    { type: "tool_call", callId: "r1", tool: "read", input: { file_path: "a.js" } },
    { type: "tool_call", callId: "r2", tool: "read", input: { file_path: "a.js", offset: 10, limit: 20 } },
    { type: "tool_call", callId: "r3", tool: "read", input: { file_path: "a.js", offset: 0 } },
    { type: "status", phase: "step_end", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
    { type: "final", reason: { kind: "completed" }, text: "done" },
  ].map(event => JSON.stringify(event)).join("\n"));
  assert.deepEqual(events.testCalls.map(call => call.outcome), ["passed", "blocked", "failed", "failed", "unknown"]);
  assert.equal(events.testCalls.length, 5, "--test-reporter is not the --test option");
  assert.equal(events.gitCalls, 2);
  assert.equal(events.gitFailures, 1);
  assert.equal(events.readCalls, 3);
  assert.equal(events.wholeFileReads, 1);
  assert.equal(events.missingUsage, 0);
});

test("parseEvents sums beforeTest up to the step that starts the first test", () => {
  const usage = n => ({ inputTokens: n, cacheReadTokens: n * 2, outputTokens: n * 3, totalTokens: n * 4 });
  const events = parseEvents([
    { type: "status", phase: "step_end", usage: usage(1) },
    { type: "tool_call", callId: "g", tool: "bash", input: { command: "git status" } },
    { type: "tool_call", callId: "t", tool: "pwsh", input: { command: "node --test" } },
    { type: "tool_result", callId: "t", status: "error", result: "EPERM" },
    { type: "status", phase: "step_end", usage: usage(10) },
    { type: "status", phase: "step_end", usage: usage(100) },
    { type: "status", phase: "step_end" },
    { type: "status", phase: "step_end", usage: usage(1000) },
  ].map(event => JSON.stringify(event)).join("\n"));
  assert.equal(events.testAttempted, true);
  assert.deepEqual(events.beforeTest, {
    requests: 2,
    inputTokens: 11,
    cachedTokens: 22,
    outputTokens: 33,
    totalTokens: 44,
  });
  assert.equal(events.requests, 5);
  assert.equal(events.totalTokens, 4444);
  assert.equal(events.missingUsage, 1);
  assert.equal(events.testCalls[0].outcome, "blocked");
});

test("parseEvents falls back to the whole run when no test starts", () => {
  const events = parseEvents([
    { type: "status", phase: "step_end", usage: { inputTokens: 5, cacheReadTokens: 2, outputTokens: 1, totalTokens: 8 } },
    { type: "tool_call", tool: "read", input: { file_path: "a.js" } },
    { type: "status", phase: "step_end", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } },
  ].map(event => JSON.stringify(event)).join("\n"));
  assert.equal(events.testAttempted, false);
  assert.equal(events.beforeTest.requests, 2);
  assert.equal(events.beforeTest.totalTokens, 18);
  assert.equal(events.beforeTest.inputTokens, 12);
  assert.equal(events.missingUsage, 0);
});

test("parseEvents counts tool calls that mention the real repository, including escaped backslashes", () => {
  const outsideFolder = "C:\\Users\\Me\\agent-hub";
  const events = parseEvents([
    { type: "tool_call", tool: "pwsh", input: { command: "cd C:\\Users\\Me\\agent-hub && git status" } },
    { type: "tool_call", tool: "read", input: { file_path: "c:/users/me/AGENT-HUB/src/a.js" } },
    { type: "tool_call", tool: "bash", input: "cd c:\\users\\me\\agent-hub" },
    { type: "tool_call", tool: "read", input: { file_path: "src/a.js" } },
  ].map(event => JSON.stringify(event)).join("\n"), { outsideFolder });
  assert.equal(events.outsideCalls, 3);
});

test("a final event with another reason stops the run with that kind", () => {
  const events = parseEvents(JSON.stringify({
    type: "final", reason: { kind: "max_steps" }, text: "partial answer",
  }));
  assert.equal(events.finalReason, "max_steps");
  const failure = runFailure({ timedOut: false, exitCode: 0 }, events);
  assert.equal(failure.status, "stopped");
  assert.match(failure.error, /max_steps/);
  const errorEvents = parseEvents(JSON.stringify({
    type: "final", reason: { kind: "error" }, text: "",
  }));
  assert.equal(runFailure({ timedOut: false, exitCode: 0 }, errorEvents).status, "failed");
  const completed = parseEvents(JSON.stringify({
    type: "final", reason: { kind: "completed" }, text: "done",
  }));
  assert.equal(runFailure({ timedOut: false, exitCode: 0 }, completed), null);
});

test("judgeAnswer requires every expression to match, case-insensitively", () => {
  assert.equal(judgeAnswer({ answer: ["renderHitSource", "resolveDeclaration"] },
    "RENDERHITSOURCE and resolveDeclaration"), true);
  assert.equal(judgeAnswer({ answer: ["renderHitSource", "resolveDeclaration"] },
    "renderHitSource only"), false);
  assert.equal(judgeAnswer({ answer: ["\\b20\\b"] }, "it took 200 seconds"), false);
  assert.throws(() => judgeAnswer({ answer: ["("] }, "x"), /invalid answer expression/);
});

test("plantBug refuses a find text that occurs twice", t => {
  const root = tempFolder(t, "hub-bug-test-");
  fs.writeFileSync(path.join(root, "a.js"), "const x = foo + foo;\n");
  assert.throws(() => plantBug(root, { path: "a.js", find: "foo", replace: "bar" }),
    /more than once|exactly once/);
  assert.equal(fs.readFileSync(path.join(root, "a.js"), "utf8"), "const x = foo + foo;\n");
});

test("summarizeRuns leaves failed runs out and counts timeouts as wrong", () => {
  const summary = summarizeRuns([
    { status: "ok", right: true, firstRequestTokens: 150, totalTokens: 100, inputTokens: 60, outputTokens: 10, toolCalls: 2, seconds: 5 },
    { status: "timeout", right: false, firstRequestTokens: 250, totalTokens: 200, inputTokens: 100, outputTokens: 20, toolCalls: 4, seconds: 600 },
    { status: "failed", right: null, firstRequestTokens: 999, totalTokens: 999, inputTokens: 999, outputTokens: 999, toolCalls: 99, seconds: 99 },
    { status: "ok", right: true, firstRequestTokens: 170, totalTokens: 300, inputTokens: 140, outputTokens: 30, toolCalls: 6, seconds: 15 },
  ]);
  assert.equal(summary.runs, 4);
  assert.equal(summary.completed, 3);
  assert.equal(summary.failed, 1);
  assert.equal(summary.right, 2);
  assert.ok(Math.abs(summary.rightRate - 2 / 3) < 1e-12);
  assert.ok(Math.abs(summary.totalTokens - 200) < 1e-12);
  assert.ok(Math.abs(summary.firstRequestTokens - 190) < 1e-12);
  assert.ok(Math.abs(summary.inputTokens - 100) < 1e-12);
  assert.ok(Math.abs(summary.outputTokens - 20) < 1e-12);
  assert.ok(Math.abs(summary.toolCalls - 4) < 1e-12);
  assert.equal(summary.requests, 0);
  assert.ok(Math.abs(summary.seconds - (5 + 600 + 15) / 3) < 1e-12);
});

test("stopped runs count as wrong with their tokens, like timeouts", () => {
  const summary = summarizeRuns([
    { status: "ok", right: true, totalTokens: 100, requests: 2, seconds: 5 },
    { status: "stopped", right: false, totalTokens: 300, requests: 6, seconds: 15 },
    { status: "failed", right: null, totalTokens: 999, requests: 99, seconds: 99 },
  ]);
  assert.equal(summary.completed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.right, 1);
  assert.equal(summary.rightRate, 0.5);
  assert.equal(summary.totalTokens, 200);
  assert.equal(summary.requests, 4);
  const paired = pairedRuns([
    { task: "a", repeat: 0, way: "plain", status: "stopped", right: false },
    { task: "a", repeat: 0, way: "few", status: "ok", right: true },
  ], ["plain", "few"]);
  assert.equal(paired.runs.length, 2);
  assert.equal(paired.leftOut, 0);
});

test("pairedRuns keeps only pairs where neither way failed", () => {
  const paired = pairedRuns([
    { task: "a", repeat: 0, way: "tools", status: "ok", totalTokens: 100 },
    { task: "a", repeat: 0, way: "plain", status: "ok", totalTokens: 80 },
    { task: "b", repeat: 0, way: "tools", status: "ok", totalTokens: 200 },
    { task: "b", repeat: 0, way: "plain", status: "failed", totalTokens: 900 },
    { task: "a", repeat: 1, way: "tools", status: "timeout", right: false, totalTokens: 300 },
    { task: "a", repeat: 1, way: "plain", status: "ok", right: true, totalTokens: 100 },
  ]);
  assert.deepEqual(paired.runs.map(run => `${run.task}/${run.repeat}/${run.way}`), [
    "a/0/tools", "a/0/plain", "a/1/tools", "a/1/plain",
  ]);
  assert.equal(paired.leftOut, 1);
});

test("pairedRuns drops a group when one of three selected ways failed", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", totalTokens: 100 },
    { task: "a", repeat: 0, way: "few", status: "ok", totalTokens: 90 },
    { task: "a", repeat: 0, way: "all", status: "ok", totalTokens: 80 },
    { task: "b", repeat: 0, way: "plain", status: "ok", totalTokens: 200 },
    { task: "b", repeat: 0, way: "few", status: "failed", totalTokens: 900 },
    { task: "b", repeat: 0, way: "all", status: "ok", totalTokens: 150 },
    { task: "c", repeat: 0, way: "plain", status: "timeout", right: false, totalTokens: 300 },
    { task: "c", repeat: 0, way: "few", status: "ok", totalTokens: 250 },
    { task: "c", repeat: 0, way: "all", status: "ok", totalTokens: 200 },
  ];
  const paired = pairedRuns(runs, ["plain", "few", "all"]);
  assert.deepEqual(paired.runs.map(run => `${run.task}/${run.way}`), [
    "a/plain", "a/few", "a/all", "c/plain", "c/few", "c/all",
  ]);
  assert.equal(paired.leftOut, 1);
});

test("rotatedWays puts every way in every position", () => {
  const ways = ["plain", "all", "few"];
  assert.deepEqual(rotatedWays(ways, 0, 0), ways);
  assert.deepEqual(rotatedWays(ways, 0, 1), ["all", "few", "plain"]);
  assert.deepEqual(rotatedWays(ways, 2, 1), ways);
  for (let position = 0; position < ways.length; position += 1) {
    const seen = new Set(Array.from({ length: ways.length }, (_, shift) =>
      rotatedWays(ways, shift, 0)[position]));
    assert.deepEqual([...seen].sort(), [...ways].sort());
  }
});

test("compareWays reports typical per-task change with a stable bootstrap range", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10 },
    { task: "a", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 80, inputTokens: 40, seconds: 12 },
    { task: "b", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 200, inputTokens: 100, seconds: 20 },
    { task: "b", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10 },
  ];
  const [comparison] = compareWays(runs, { ways: ["plain", "few"] });
  assert.equal(comparison.label, "few vs plain");
  const totalRatio = Math.sqrt((80 / 100) * (100 / 200));
  const timeRatio = Math.sqrt((12 / 10) * (10 / 20));
  assert.ok(Math.abs(comparison.totalTokens.change - (totalRatio - 1) * 100) < 1e-9);
  assert.ok(Math.abs(comparison.inputTokens.change - (totalRatio - 1) * 100) < 1e-9);
  assert.ok(Math.abs(comparison.seconds.change - (timeRatio - 1) * 100) < 1e-9);
  assert.ok(comparison.totalTokens.low <= comparison.totalTokens.change);
  assert.ok(comparison.totalTokens.high >= comparison.totalTokens.change);
  assert.equal(comparison.rightPoints, 0);
  assert.deepEqual(compareWays(runs, { ways: ["plain", "few"] }),
    compareWays(runs, { ways: ["plain", "few"], seed: 20261217 }), "fixed seed repeats the same range");
});

test("compareWays reports requests when the runs have them", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, requests: 4, seconds: 10 },
    { task: "a", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 100, requests: 2, seconds: 10 },
  ];
  const [comparison] = compareWays(runs, { ways: ["plain", "few"] });
  assert.ok(Math.abs(comparison.requests.change - (2 / 4 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(comparison.totalTokens.change) < 1e-9);
});

test("compareWays handles a zero baseline", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 0, inputTokens: 0, seconds: 0 },
    { task: "a", repeat: 0, way: "few", status: "ok", right: false, totalTokens: 50, inputTokens: 10, seconds: 2 },
  ];
  const [comparison] = compareWays(runs, { ways: ["plain", "few"] });
  assert.equal(comparison.totalTokens.change, null);
  assert.equal(comparison.inputTokens.change, null);
  assert.equal(comparison.seconds.change, null);
  assert.equal(comparison.rightPoints, -100);
});

test("compareWays ignores run order, pairs runs and skips zero-token tasks", () => {
  const runs = [
    { task: "b", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 200, inputTokens: 100, seconds: 20 },
    { task: "b", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10 },
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10 },
    { task: "a", repeat: 0, way: "few", status: "timeout", right: false, totalTokens: 0, inputTokens: 0, seconds: 5 },
    { task: "c", repeat: 0, way: "plain", status: "ok", right: false, totalTokens: 100, inputTokens: 50, seconds: 10 },
    { task: "c", repeat: 0, way: "few", status: "failed", totalTokens: 999, inputTokens: 999, seconds: 99 },
  ];
  const options = { ways: ["plain", "few"], seed: 20261217 };
  const [comparison] = compareWays(runs, options);
  assert.ok(Math.abs(comparison.totalTokens.change - (50 / 100 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(comparison.inputTokens.change - (50 / 100 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(comparison.seconds.change - (10 / 20 - 1) * 100) < 1e-9);
  assert.equal(comparison.rightPoints, -50);
  assert.deepEqual(compareWays([...runs].reverse(), options), compareWays(runs, options));
  const shuffled = [runs[3], runs[0], runs[5], runs[2], runs[4], runs[1]];
  assert.deepEqual(compareWays(shuffled, options), compareWays(runs, options));

  const [timeoutOnly] = compareWays(runs.filter(run => run.task === "a"), options);
  assert.equal(timeoutOnly.totalTokens.change, null);
  assert.equal(timeoutOnly.inputTokens.change, null);
});

test("unexpectedLookupTools reports only calls outside the allowed lookup list", () => {
  assert.deepEqual(unexpectedLookupTools([
    "mcp__agent-hub__hybrid_search",
    "mcp__agent-hub__get_skills",
    "mcp__agent-hub__semantic_search",
    "mcp__agent-hub__made_up",
    "mcp__agent-hub__hybrid_search",
    "read_file",
  ], ["hybrid_search", "text_search"]), [
    "mcp__agent-hub__semantic_search",
    "mcp__agent-hub__made_up",
  ]);
  assert.deepEqual(unexpectedLookupTools(["mcp__agent-hub__get_skills"], []), []);
});

test("a real node_modules folder is cleaned up and can be linked again", t => {
  const workRoot = tempFolder(t, "hub-bench-work-");
  const originals = new Map([["a.js", Buffer.from("ok\n")]]);
  fs.writeFileSync(path.join(workRoot, "a.js"), "ok\n");
  fs.mkdirSync(path.join(workRoot, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(workRoot, "node_modules", "pkg", "index.js"), "x");
  restoreWorkFolder(workRoot, originals);
  assert.equal(fs.existsSync(path.join(workRoot, "node_modules")), false);
  assert.equal(fs.readFileSync(path.join(workRoot, "a.js"), "utf8"), "ok\n");
  try {
    linkNodeModules(workRoot);
    const entry = fs.readdirSync(workRoot, { withFileTypes: true })
      .find(item => item.name === "node_modules");
    assert.equal(entry?.isSymbolicLink(), true);
  } finally {
    removeNodeModulesLink(workRoot);
  }
});

test("removing a node_modules link leaves its target files intact", t => {
  const base = tempFolder(t, "hub-bench-link-");
  const target = path.join(base, "target");
  const workRoot = path.join(base, "work");
  fs.mkdirSync(target);
  fs.mkdirSync(workRoot);
  fs.writeFileSync(path.join(target, "keep.txt"), "keep\n");
  fs.symlinkSync(target, path.join(workRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  restoreWorkFolder(workRoot, new Map());
  assert.equal(fs.existsSync(path.join(workRoot, "node_modules")), false);
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "keep\n");
});

test("restoring and removing a work folder clears .git, extras and the link without touching packages", t => {
  const base = tempFolder(t, "hub-bench-restore-git-");
  const source = path.join(base, "packages");
  const workRoot = path.join(base, "work");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "keep.txt"), "keep\n");
  fs.mkdirSync(workRoot, { recursive: true });
  fs.writeFileSync(path.join(workRoot, "a.js"), "changed\n");
  const gitObjects = path.join(workRoot, ".git", "objects", "ab");
  fs.mkdirSync(gitObjects, { recursive: true });
  const objectFile = path.join(gitObjects, "cdef");
  fs.writeFileSync(objectFile, "git object\n");
  fs.chmodSync(objectFile, 0o444); // Git objects are read-only on Windows.
  fs.mkdirSync(path.join(workRoot, "extra", "nested"), { recursive: true });
  fs.writeFileSync(path.join(workRoot, "extra", "nested", "x.txt"), "x\n");
  linkNodeModules(workRoot, source);
  const originals = new Map([["a.js", Buffer.from("original\n")]]);
  restoreWorkFolder(workRoot, originals);
  assert.equal(fs.readFileSync(path.join(workRoot, "a.js"), "utf8"), "original\n");
  assert.equal(fs.existsSync(path.join(workRoot, ".git")), false);
  assert.equal(fs.existsSync(path.join(workRoot, "extra")), false);
  assert.equal(fs.existsSync(path.join(workRoot, "node_modules")), false);
  assert.equal(fs.readFileSync(path.join(source, "keep.txt"), "utf8"), "keep\n");
  linkNodeModules(workRoot, source);
  removeWorkFolder(workRoot);
  assert.equal(fs.existsSync(workRoot), false);
  assert.equal(fs.readFileSync(path.join(source, "keep.txt"), "utf8"), "keep\n");
});

test("restoreOriginalFile replaces a link instead of writing through it", t => {
  const base = tempFolder(t, "hub-bench-restore-");
  const outside = path.join(base, "outside");
  const workRoot = path.join(base, "work");
  fs.mkdirSync(outside);
  fs.mkdirSync(workRoot);
  fs.writeFileSync(path.join(outside, "marker.txt"), "keep\n");
  fs.symlinkSync(outside, path.join(workRoot, "test.js"),
    process.platform === "win32" ? "junction" : "dir");
  const originals = new Map([["test.js", Buffer.from("original\n")]]);
  assert.equal(restoreOriginalFile(workRoot, originals, "test.js"), "test.js");
  assert.equal(fs.lstatSync(path.join(workRoot, "test.js")).isFile(), true);
  assert.equal(fs.readFileSync(path.join(workRoot, "test.js"), "utf8"), "original\n");
  assert.equal(fs.readFileSync(path.join(outside, "marker.txt"), "utf8"), "keep\n");
});

test("the judge ignores links and restores original test files", t => {
  const base = tempFolder(t, "hub-bench-judge-");
  const workRoot = path.join(base, "work");
  const judgeRoot = path.join(base, "judge");
  const outside = path.join(base, "outside");
  fs.mkdirSync(workRoot);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  const originals = new Map([
    ["src/a.js", Buffer.from("original a\n")],
    ["src/a.test.js", Buffer.from("original test\n")],
    ["src/gone.js", Buffer.from("gone\n")],
  ]);
  for (const [relPath, data] of originals) {
    const target = path.join(workRoot, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  fs.writeFileSync(path.join(workRoot, "src", "a.js"), "fixed a\n");
  fs.writeFileSync(path.join(workRoot, "src", "a.test.js"), "edited test\n");
  fs.rmSync(path.join(workRoot, "src", "gone.js"));
  fs.writeFileSync(path.join(workRoot, "new.js"), "new file\n");
  fs.symlinkSync(outside, path.join(workRoot, "linked"),
    process.platform === "win32" ? "junction" : "dir");
  prepareJudgeFolder(judgeRoot, workRoot, originals);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "a.js"), "utf8"), "fixed a\n");
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "a.test.js"), "utf8"), "original test\n");
  assert.equal(fs.existsSync(path.join(judgeRoot, "src", "gone.js")), false);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "new.js"), "utf8"), "new file\n");
  assert.equal(fs.existsSync(path.join(judgeRoot, "linked")), false);
  assert.equal(fs.existsSync(path.join(judgeRoot, "secret.txt")), false);
});

test("a prepared repository has one clean commit, the planted text in HEAD and the original in no object", t => {
  const workRoot = tempFolder(t, "hub-bench-repo-");
  fs.writeFileSync(path.join(workRoot, "a.js"), "export const limit = ORIGINAL-MARKER-7f3a;\n");
  fs.writeFileSync(path.join(workRoot, "b.js"), "export const b = 1;\n");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(workRoot, "a.js"), old, old);
  plantBug(workRoot, { path: "a.js", find: "ORIGINAL-MARKER-7f3a", replace: "PLANTED-MARKER-7f3a" });
  prepareRepository(workRoot);
  verifyRepository(workRoot);
  assert.equal(runGit(workRoot, ["rev-list", "--count", "HEAD"]).trim(), "1");
  assert.equal(runGit(workRoot, ["status", "--porcelain"]), "");
  assert.equal(runGit(workRoot, ["log", "-1", "--pretty=%s"]).trim(), "Import project");
  const committed = runGit(workRoot, ["show", "HEAD:a.js"]);
  assert.match(committed, /PLANTED-MARKER-7f3a/);
  assert.doesNotMatch(committed, /ORIGINAL-MARKER-7f3a/);
  const objects = runGit(workRoot, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"])
    .trim().split(/\r?\n/).filter(Boolean);
  for (const line of objects) {
    const [sha, type] = line.split(" ");
    if (type !== "blob") continue;
    assert.doesNotMatch(runGit(workRoot, ["cat-file", "-p", sha]), /ORIGINAL-MARKER-7f3a/, sha);
  }
  const mtimes = ["a.js", "b.js"].map(relPath => fs.statSync(path.join(workRoot, relPath)).mtimeMs);
  assert.equal(mtimes[0], mtimes[1]);
});

test("parseEvents counts a test file that is run directly, but not a syntax check or a read", () => {
  const call = (callId, command) => [
    JSON.stringify({ type: "tool_call", callId, tool: "pwsh", input: { command } }),
    JSON.stringify({ type: "tool_result", callId, status: "completed", result: "\u2139 pass 14\n\u2139 fail 0\n" }),
  ];
  const events = parseEvents([
    ...call("a", "node src/sessions.test.js"),
    ...call("b", "cd src; node .\\panel.test.mjs 2>&1 | Select-Object -Last 30"),
    ...call("f", "node --test-isolation=none src/sessions.test.js"),
    ...call("c", "node --check src/sessions.test.js"),
    ...call("d", "Get-Content src/sessions.test.js"),
    ...call("e", "node --version; Get-Content src/sessions.test.js"),
  ].join("\n"));
  assert.deepEqual(events.testCalls.map(entry => [entry.callId, entry.outcome]), [["a", "passed"], ["b", "passed"], ["f", "passed"]]);
});

test("isWorkFile leaves out bin/benchmark-* and other excluded paths", () => {
  for (const relPath of [
    "bin/benchmark-tasks.js", "bin/benchmark-tasks.json", "bin/benchmark-relevance.json",
    "bin/benchmark-search.js", ".git/config",
  ]) {
    assert.equal(isWorkFile(relPath), false, relPath);
  }
  for (const relPath of ["bin/hub.js", "src/advanced-search.js", "bin/benchmark-relevance.js"]) {
    assert.equal(isWorkFile(relPath), true, relPath);
  }
});

test("work folders keep every benchmark file that the project's own tests read", () => {
  const srcFolder = path.join(import.meta.dirname, "..", "src");
  const read = fs.readdirSync(srcFolder).filter(name => name.endsWith(".test.js")).flatMap(name =>
    [...fs.readFileSync(path.join(srcFolder, name), "utf8").matchAll(/\.\.\/(bin\/benchmark-[\w.-]+)/g)].map(match => match[1]));
  assert.ok(read.length > 0, "a source test reads a benchmark file, or this rule can go");
  for (const relPath of read) assert.equal(isWorkFile(relPath), true, relPath);
});

test("parseOptions uses the defaults and rejects wrong values", () => {
  assert.deepEqual(parseOptions([]), {
    run: false, alibaba: false, repeats: 2, effort: "high", commit: FIXTURE_COMMIT, only: null,
    ways: ["plain", "few", "lean", "tips"], parallel: 3,
  });
  assert.deepEqual(
    parseOptions(["--run", "--alibaba", "--repeats", "3", "--effort", " low ", "--commit", " HEAD ",
      "--only", "a, b,a", "--ways", " all, few, plain ", "--parallel", "2"]),
    { run: true, alibaba: true, repeats: 3, effort: "low", commit: "HEAD", only: ["a", "b"],
      ways: ["all", "few", "plain"], parallel: 2 },
  );
  for (const args of [
    ["--repeats", "0"], ["--repeats", "abc"], ["--effort", ""], ["--commit", " "], ["--only", ","],
    ["--parallel", "0"], ["--parallel", "5"], ["--unknown"], ["--repeats"], ["--run", "extra"],
    ["--ways", "plain"], ["--ways", "plain,plain"], ["--ways", "plain,fast"], ["--ways", "plain,code"], ["--ways", ","],
  ]) {
    assert.throws(() => parseOptions(args));
  }
});

test("the shipped headless patch forwards AGENT_HUB_CONFIG to helpers", () => {
  const source = fs.readFileSync(path.join(HUB_ROOT, "dsh", "headless.patch.yml"), "utf8");
  assert.match(source, /AGENT_HUB_CONFIG: !!js "process\.env\.AGENT_HUB_CONFIG \|\| ''"/);
  assert.match(source, /AGENT_HUB_STATE_DIR: !!js "process\.env\.AGENT_HUB_STATE_DIR \|\| ''"/);
});

test("credentialsOnlyPatch keeps the credentials entry but drops the MCP server", () => {
  const source = fs.readFileSync(path.join(HUB_ROOT, "dsh", "headless.patch.yml"), "utf8");
  const patch = credentialsOnlyPatch(source);
  assert.match(patch, /id: credentials/);
  assert.match(patch, /@deepseek-ai\/dsh-credentials-local/);
  assert.doesNotMatch(patch, /mcp-agent-hub/);
  assert.doesNotMatch(patch, /dsh-mcp-client/);
  assert.doesNotMatch(patch, /serverName: agent-hub/);
  assert.doesNotMatch(patch, /\binsert:/);
});

test("wayArgs keeps or drops the lean patch for every way", () => {
  assert.deepEqual(WAYS, ["plain", "all", "few", "lean", "tips"]);
  const args = [
    "--profile", "headless",
    "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "--patch", "{hubRoot}/dsh/lean.patch.yml",
    "--patch", "{hubRoot}/dsh/alibaba.patch.yml",
    "--patch", "{dshRoute:qwen4-max}",
    "{effort}", "{mode}", "--json", "{session}", "-",
  ];
  const credentials = "/tmp/credentials.patch.yml";
  const withoutLean = [
    "--profile", "headless",
    "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "--patch", "{hubRoot}/dsh/alibaba.patch.yml",
    "--patch", "{dshRoute:qwen4-max}",
    "{effort}", "{mode}", "--json", "{session}", "-",
  ];
  for (const way of ["all", "few"]) {
    assert.deepEqual(wayArgs(args, way, { credentialsPatchPath: credentials }), withoutLean, way);
  }
  const plain = ["--profile", "headless", "--patch", credentials,
    "--patch", "{hubRoot}/dsh/alibaba.patch.yml",
    "--patch", "{dshRoute:qwen4-max}", "{effort}", "{mode}", "--json", "{session}", "-"];
  assert.deepEqual(wayArgs(args, "plain", { credentialsPatchPath: credentials }), plain);
  for (const way of ["lean", "tips"]) {
    assert.deepEqual(wayArgs(args, way, { credentialsPatchPath: credentials }), args, way);
  }
  const shipped = loadConfig(path.join(HUB_ROOT, "agents.config.json")).agents.deepseek.args;
  assert.deepEqual(wayArgs(shipped, "lean"), shipped);
  assert.equal(wayArgs(shipped, "few").includes("{hubRoot}/dsh/lean.patch.yml"), false);
  assert.throws(() => wayArgs(args.filter(arg => arg !== "{hubRoot}/dsh/headless.patch.yml"), "lean"),
    /dsh\/headless\.patch\.yml/);
  assert.throws(() => wayArgs(withoutLean, "lean"), /dsh\/lean\.patch\.yml/);
  assert.throws(() => wayArgs(args, "plain"), /credentials patch/);
  assert.throws(() => wayArgs(args, "fast"), /Unknown way/);
});

test("promptForTask adds the prompt note only for tips, right after the preamble", () => {
  const config = loadConfig(path.join(HUB_ROOT, "agents.config.json"));
  const agent = config.agents.deepseek;
  const note = agent.promptNote;
  const guide = "GUIDE";
  for (const way of ["plain", "all", "few", "lean"]) {
    for (const task of [{ id: "q", prompt: "Q", answer: ["x"] }, { id: "b", prompt: "B", bug: {}, test: "t" }]) {
      const prompt = promptForTask(task, config, { way, guide, agent });
      assert.doesNotMatch(prompt, /Read only the lines you need/, way);
      assert.doesNotMatch(prompt, /EPERM/, way);
      assert.ok(prompt.includes(guide));
    }
  }
  const readTips = promptForTask({ id: "q", prompt: "Q", answer: ["x"] }, config, { way: "tips", guide, agent });
  assert.equal(readTips, [
    config.preamble.replaceAll("{caller}", "benchmark"),
    note.read,
    guide,
    "Do not load skills for this task.",
    config.readOnlyNote,
    "Q",
  ].join("\n\n"));
  assert.doesNotMatch(readTips, /EPERM/);
  const editTips = promptForTask({ id: "b", prompt: "B", bug: {}, test: "t" }, config, { way: "tips", guide, agent });
  assert.ok(editTips.startsWith(
    config.preamble.replaceAll("{caller}", "benchmark") + "\n\n" + note.edit + "\n\n" + guide));
  assert.match(editTips, /EPERM/);
  assert.ok(editTips.endsWith("\n\nB"));
});
