import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import {
  applyFeature,
  buildRunRecord,
  cleanupTempFolders,
  collectSubagentUsage,
  combineUsageParts,
  compareWays,
  credentialsOnlyPatch,
  decodeZstdFrames,
  failedTestFiles,
  FIXTURE_COMMIT,
  hasIncompleteUsage,
  incompleteUsageReason,
  isWorkFile,
  judgeAnswer,
  linkNodeModules,
  loadTasks,
  missingChildLogsFor,
  pairedRuns,
  parseEvents,
  parseOptions,
  parseSessionLog,
  plantBug,
  printBugReport,
  prepareJudgeFolder,
  prepareRepository,
  printReport,
  promptForTask,
  removeEntry,
  removeNodeModulesLink,
  removeWorkFolder,
  restoreOriginalFile,
  restoreWorkFolder,
  rotatedWays,
  runFailure,
  runGit,
  scoutNextAction,
  searchWayStats,
  selectTasks,
  scoutPromptForTask,
  shouldCollectChildren,
  summarizeRuns,
  taskTestFiles,
  taskTimeoutMs,
  tokenCost,
  unexpectedLookupTools,
  validateTaskDefinition,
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

test("the judge ignores links, restores test files and keeps files outside src original", t => {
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
    ["packaging/install.ps1", Buffer.from("original installer\n")],
    ["bin/tool.js", Buffer.from("original tool\n")],
  ]);
  for (const [relPath, data] of originals) {
    const target = path.join(workRoot, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  fs.writeFileSync(path.join(workRoot, "src", "a.js"), "fixed a\n");
  fs.writeFileSync(path.join(workRoot, "src", "a.test.js"), "edited test\n");
  fs.rmSync(path.join(workRoot, "src", "gone.js"));
  fs.writeFileSync(path.join(workRoot, "src", "new.js"), "new source\n");
  fs.writeFileSync(path.join(workRoot, "new.js"), "new root file\n");
  fs.writeFileSync(path.join(workRoot, "packaging", "install.ps1"), "helper installer\n");
  fs.rmSync(path.join(workRoot, "bin", "tool.js"));
  fs.symlinkSync(outside, path.join(workRoot, "linked"),
    process.platform === "win32" ? "junction" : "dir");
  prepareJudgeFolder(judgeRoot, workRoot, originals);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "a.js"), "utf8"), "fixed a\n");
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "a.test.js"), "utf8"), "original test\n");
  assert.equal(fs.existsSync(path.join(judgeRoot, "src", "gone.js")), false);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "new.js"), "utf8"), "new source\n");
  assert.equal(fs.existsSync(path.join(judgeRoot, "new.js")), false);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "packaging", "install.ps1"), "utf8"),
    "original installer\n");
  assert.equal(fs.readFileSync(path.join(judgeRoot, "bin", "tool.js"), "utf8"), "original tool\n");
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
    run: false, alibaba: false, repeats: 2, effort: "high", commit: FIXTURE_COMMIT, only: null, long: false,
    ways: ["plain", "few", "lean", "tips"], parallel: 3,
  });
  assert.deepEqual(
    parseOptions(["--run", "--alibaba", "--repeats", "3", "--effort", " low ", "--commit", " HEAD ",
      "--only", "a, b,a", "--ways", " all, few, plain ", "--parallel", "2"]),
    { run: true, alibaba: true, repeats: 3, effort: "low", commit: "HEAD", only: ["a", "b"],
      long: false, ways: ["all", "few", "plain"], parallel: 2 },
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
  assert.deepEqual(WAYS, ["plain", "all", "few", "lean", "tips", "scout", "manager"]);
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

test("parseEvents records the parent session id, longest request and efforts", () => {
  const events = parseEvents([
    { type: "session", sessionId: "parent-1" },
    { type: "model/selection", data: { reasoningEffort: "high" } },
    { type: "status", phase: "step_end", usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 10, totalTokens: 160 } },
    { type: "status", phase: "step_end", usage: { inputTokens: 20, cacheReadTokens: 30, outputTokens: 5, totalTokens: 55 } },
  ].map(event => JSON.stringify(event)).join("\n"));
  assert.equal(events.sessionId, "parent-1");
  assert.deepEqual(events.efforts, ["high"]);
  assert.equal(events.inputTokens, 120);
  assert.equal(events.cachedTokens, 80);
  assert.equal(events.longestRequestTokens, 150);
  assert.equal(events.cost, tokenCost({ inputTokens: 120, cachedTokens: 80, outputTokens: 15 }));
});

test("applyFeature deletes files and cuts exact marker ranges with replacement", t => {
  const root = tempFolder(t, "hub-feature-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "gone.js"), "gone\n");
  fs.writeFileSync(path.join(root, "src", "a.js"), "start\nMIDDLE-old-END\nend\n");
  const spec = applyFeature(root, {
    delete: ["src/gone.js"],
    cut: [{ path: "src/a.js", from: "MIDDLE-", to: "END", replace: "new-" }],
  });
  assert.equal(fs.existsSync(path.join(root, "src", "gone.js")), false);
  assert.equal(fs.readFileSync(path.join(root, "src", "a.js"), "utf8"), "start\nnew-END\nend\n");
  assert.deepEqual(spec.delete, ["src/gone.js"]);
});

test("applyFeature refuses bad shapes, paths and missing or repeated markers", t => {
  const root = tempFolder(t, "hub-feature-refuse-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.js"), "alpha beta alpha\n");
  fs.writeFileSync(path.join(root, "src", "b.js"), "one TOKEN two TOKEN\n");
  fs.writeFileSync(path.join(root, "src", "c.js"), "unique-from unique-to\n");
  fs.writeFileSync(path.join(root, "src", "d.js"), "unique-from END then END\n");
  fs.writeFileSync(path.join(root, "src", "unique.js"), "unique from and to\n");
  fs.mkdirSync(path.join(root, "src", "folder"));
  const cases = [
    [null, /feature must be an object/],
    [[], /feature must be an object/],
    [{}, /needs at least one delete or cut/],
    [{ delete: "a.js" }, /delete must be an array/],
    [{ delete: ["a.js"], extra: true }, /unknown key/],
    [{ delete: ["../outside.js"] }, /stay inside/],
    [{ delete: ["C:/abs.js"] }, /stay inside/],
    [{ delete: ["src/folder"] }, /is not a file/],
    [{ delete: ["src/nope.js"] }, /was not found/],
    [{ cut: "x" }, /cut must be an array/],
    [{ cut: [null] }, /must be an object/],
    [{ cut: [{ path: "src/a.js", from: "alpha", to: "beta", extra: 1 }] }, /unknown key/],
    [{ cut: [{ path: "../a.js", from: "alpha", to: "beta" }] }, /stay inside/],
    [{ cut: [{ path: "src/a.js", from: "", to: "beta" }] }, /from must be a non-empty string/],
    [{ cut: [{ path: "src/a.js", from: "alpha", to: "" }] }, /to must be a non-empty string/],
    [{ cut: [{ path: "src/a.js", from: "alpha", to: "beta", replace: 1 }] }, /replace must be a string/],
    [{ cut: [{ path: "src/missing.js", from: "x", to: "y" }] }, /could not be read/],
    [{ cut: [{ path: "src/a.js", from: "missing", to: "beta" }] }, /from text in src\/a\.js was not found/],
    [{ cut: [{ path: "src/a.js", from: "alpha", to: "beta" }] }, /from text in src\/a\.js occurs more than once/],
    [{ cut: [{ path: "src/b.js", from: "TOKEN", to: "TOKEN" }] }, /from text in src\/b\.js occurs more than once/],
    [{ cut: [{ path: "src/c.js", from: "unique-from", to: "absent" }] }, /to text in src\/c\.js was not found after from/],
    [{ cut: [{ path: "src/d.js", from: "unique-from", to: "END" }] }, /to text in src\/d\.js occurs more than once/],
  ];
  for (const [feature, pattern] of cases) {
    assert.throws(() => applyFeature(root, feature), pattern, JSON.stringify(feature));
  }
  assert.equal(fs.readFileSync(path.join(root, "src", "unique.js"), "utf8"), "unique from and to\n");
});

test("deleted feature files restore and the judge holds helper files and original tests", t => {
  const base = tempFolder(t, "hub-feature-judge-");
  const workRoot = path.join(base, "work");
  const judgeRoot = path.join(base, "judge");
  const originals = new Map([
    ["src/old.js", Buffer.from("old original\n")],
    ["src/old.test.js", Buffer.from("original test\n")],
    ["src/keep.js", Buffer.from("keep ORIGINAL\n")],
  ]);
  for (const [relPath, data] of originals) {
    const target = path.join(workRoot, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  applyFeature(workRoot, {
    delete: ["src/old.js"],
    cut: [{ path: "src/keep.js", from: "ORIGINAL", to: "\n", replace: "CUT" }],
  });
  assert.equal(fs.existsSync(path.join(workRoot, "src", "old.js")), false);
  assert.equal(fs.readFileSync(path.join(workRoot, "src", "keep.js"), "utf8"), "keep CUT\n");
  fs.writeFileSync(path.join(workRoot, "src", "keep.js"), "helper keep\n");
  fs.writeFileSync(path.join(workRoot, "src", "new.js"), "helper new\n");
  fs.writeFileSync(path.join(workRoot, "src", "old.test.js"), "helper edited test\n");
  prepareJudgeFolder(judgeRoot, workRoot, originals);
  assert.equal(fs.existsSync(path.join(judgeRoot, "src", "old.js")), false);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "keep.js"), "utf8"), "helper keep\n");
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "new.js"), "utf8"), "helper new\n");
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "old.test.js"), "utf8"), "original test\n");
  fs.writeFileSync(path.join(workRoot, "src", "old.js"), "helper recreated\n");
  prepareJudgeFolder(judgeRoot, workRoot, originals);
  assert.equal(fs.readFileSync(path.join(judgeRoot, "src", "old.js"), "utf8"), "helper recreated\n");
  restoreWorkFolder(workRoot, originals);
  assert.equal(fs.readFileSync(path.join(workRoot, "src", "old.js"), "utf8"), "old original\n");
  assert.equal(fs.readFileSync(path.join(workRoot, "src", "keep.js"), "utf8"), "keep ORIGINAL\n");
  assert.equal(fs.existsSync(path.join(workRoot, "src", "new.js")), false);
});

test("task validation requires exactly one of answer, bug or feature and validates features", () => {
  const base = { id: "t", prompt: "p" };
  assert.throws(() => validateTaskDefinition({ ...base }), /exactly one of answer, bug or feature/);
  assert.throws(() => validateTaskDefinition({ ...base, answer: ["x"], bug: {} }), /exactly one/);
  assert.throws(() => validateTaskDefinition({ ...base, bug: {}, feature: { delete: ["a"] }, test: "a.test.js" }), /exactly one/);
  assert.throws(() => validateTaskDefinition({ ...base, answer: ["x"], feature: { delete: ["a"] } }), /exactly one/);
  assert.throws(() => validateTaskDefinition({ ...base, feature: { delete: ["a"] } }), /needs a test file/);
  assert.throws(() => validateTaskDefinition({ ...base, feature: { delete: ["../x"] }, test: "src/x.test.js" }), /stay inside/);
  assert.throws(() => validateTaskDefinition({ ...base, feature: { nope: [] }, test: "src/x.test.js" }), /unknown key/);
  assert.equal(validateTaskDefinition({ ...base, feature: { delete: ["src/x.js"] }, test: "src/x.test.js" }).id, "t");
  assert.equal(validateTaskDefinition({ ...base, answer: ["x"] }).id, "t");
});

test("selection keeps short tasks by default, --long selects feature tasks and --only names any task", () => {
  const tasks = loadTasks();
  const shortIds = selectTasks(tasks).map(task => task.id);
  const longIds = selectTasks(tasks, { long: true }).map(task => task.id);
  assert.deepEqual(longIds, ["symbol-tools", "powershell"]);
  assert.ok(shortIds.includes("callers"));
  assert.equal(shortIds.includes("symbol-tools"), false);
  assert.equal(shortIds.includes("powershell"), false);
  assert.deepEqual(selectTasks(tasks, { only: ["symbol-tools", "tests-first"] }).map(task => task.id),
    ["tests-first", "symbol-tools"]);
  assert.equal(selectTasks(tasks, { long: false }).length, tasks.filter(task => !task.feature).length);
  assert.equal(tasks.filter(task => task.feature).length, 2);
});

test("parseOptions accepts --long and the new ways while keeping the default ways", () => {
  const defaults = parseOptions([]);
  assert.equal(defaults.long, false);
  assert.deepEqual(defaults.ways, ["plain", "few", "lean", "tips"]);
  const long = parseOptions(["--long", "--ways", "tips,scout,manager"]);
  assert.equal(long.long, true);
  assert.deepEqual(long.ways, ["tips", "scout", "manager"]);
  assert.deepEqual(parseOptions(["--long", "--ways", "scout,manager"]).ways, ["scout", "manager"]);
  assert.throws(() => parseOptions(["--ways", "plain,fast"]), /unknown way/);
});

test("wayArgs gives scout the tips args and inserts the manager patch right after the lean pair", () => {
  const credentials = "/tmp/credentials.patch.yml";
  const args = [
    "--profile", "headless",
    "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "--patch", "{hubRoot}/dsh/lean.patch.yml",
    "--patch", "{hubRoot}/dsh/alibaba.patch.yml",
    "--patch", "{dshRoute:qwen4-max}",
    "{effort}", "{mode}", "--json", "{session}", "-",
  ];
  assert.deepEqual(wayArgs(args, "scout", { credentialsPatchPath: credentials }), args);
  assert.deepEqual(wayArgs(args, "manager", { credentialsPatchPath: credentials }), [
    "--profile", "headless",
    "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "--patch", "{hubRoot}/dsh/lean.patch.yml",
    "--patch", "{hubRoot}/dsh/manager.patch.yml",
    "--patch", "{hubRoot}/dsh/alibaba.patch.yml",
    "--patch", "{dshRoute:qwen4-max}",
    "{effort}", "{mode}", "--json", "{session}", "-",
  ]);
  const shipped = loadConfig(path.join(HUB_ROOT, "agents.config.json")).agents.deepseek.args;
  const shippedManager = wayArgs(shipped, "manager");
  const leanAt = shippedManager.indexOf("{hubRoot}/dsh/lean.patch.yml");
  assert.deepEqual(shippedManager.slice(leanAt + 1, leanAt + 3), ["--patch", "{hubRoot}/dsh/manager.patch.yml"]);
  assert.equal(shippedManager.includes("{hubRoot}/dsh/alibaba.patch.yml"), false);
  assert.match(fs.readFileSync(path.join(HUB_ROOT, "dsh", "manager.patch.yml"), "utf8"), /toolName: subagent/);
});

test("promptForTask adds the manager sentence and scout answer block in the right places", () => {
  const config = loadConfig(path.join(HUB_ROOT, "agents.config.json"));
  const agent = config.agents.deepseek;
  const guide = "GUIDE";
  const sentence = "If you expect to open more than five files before you can start, give the search to one subagent " +
    "and ask for file:line places in at most 300 words. Do small lookups yourself.";
  const editTask = { id: "f", prompt: "TASK", feature: { delete: ["x"] }, test: "x.test.js" };
  const manager = promptForTask(editTask, config, { way: "manager", guide, agent });
  const parts = manager.split("\n\n");
  assert.equal(parts[0], config.preamble.replaceAll("{caller}", "benchmark"));
  assert.equal(parts[1], agent.promptNote.edit);
  assert.equal(parts[2], sentence);
  assert.ok(manager.includes(guide));
  assert.ok(manager.endsWith("\n\nTASK"));
  const managerRead = promptForTask({ id: "q", prompt: "Q", answer: ["x"] }, config, { way: "manager", guide, agent });
  assert.ok(managerRead.includes(agent.promptNote.read));
  assert.equal(managerRead.includes(agent.promptNote.edit), false);
  assert.ok(managerRead.includes(config.readOnlyNote));
  const scoutPlain = promptForTask(editTask, config, { way: "scout", guide, agent });
  assert.ok(scoutPlain.startsWith(parts[0] + "\n\n" + agent.promptNote.edit + "\n\n" + guide));
  assert.equal(scoutPlain.includes("Places another helper found"), false);
  const scoutText = "src/a.js:10  does a thing";
  const scout = promptForTask(editTask, config, { way: "scout", guide, agent, scoutAnswer: scoutText });
  assert.ok(scout.includes("Places another helper found. Check them before you rely on them.\n\n" + scoutText));
  assert.ok(scout.indexOf("Places another helper found") < scout.lastIndexOf("TASK"));
  assert.ok(scout.endsWith("\n\nTASK"));
  const scoutRead = promptForTask({ id: "q", prompt: "Q", answer: ["x"] }, config,
    { way: "scout", guide, agent, scoutAnswer: "PLACE" });
  assert.ok(scoutRead.indexOf(config.readOnlyNote) < scoutRead.indexOf("Places another helper found"));
  const limited = promptForTask(editTask, config, { way: "scout", guide, agent, scoutAnswer: "x".repeat(5000) });
  assert.ok(limited.includes("x".repeat(4000)));
  assert.equal(limited.includes("x".repeat(4001)), false);
});

test("scoutPromptForTask asks only for places with the read note and readOnlyNote", () => {
  const config = loadConfig(path.join(HUB_ROOT, "agents.config.json"));
  const agent = config.agents.deepseek;
  const task = { id: "f", prompt: "TASK", feature: { delete: ["x"] }, test: "x.test.js" };
  const prompt = scoutPromptForTask(task, config, { guide: "GUIDE", agent });
  assert.ok(prompt.includes(agent.promptNote.read));
  assert.equal(prompt.includes(agent.promptNote.edit), false);
  assert.ok(prompt.includes(config.readOnlyNote));
  assert.match(prompt, /file:line/);
  assert.match(prompt, /at most 300 words/);
  assert.match(prompt, /No plan, no code/);
  assert.ok(prompt.endsWith("\n\nTASK"));
});

function sessionFrames(events, { truncated = false } = {}) {
  const frames = [];
  for (const batch of events) {
    frames.push(zstdCompressSync(Buffer.from(batch.map(event => JSON.stringify(event)).join("\n") + "\n")));
  }
  if (!truncated || !frames.length) return Buffer.concat(frames);
  const last = frames.pop();
  return Buffer.concat([...frames, last.subarray(0, Math.max(1, last.length - 4))]);
}

function skippableFrame(payload = Buffer.from("skip")) {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x184d2a50, 0);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

test("multi-frame zstd logs match children by parentSession and keep decoded frames from a cut-off tail", t => {
  const base = tempFolder(t, "hub-dsh-sessions-");
  const dshHome = path.join(base, "dsh");
  const writeSession = (folder, id, events, options) => {
    const dir = path.join(dshHome, "sessions", "cwd-folder", folder, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), sessionFrames(events, options));
  };
  const header = { type: "session", id: "child-1", cwd: "/work", parentSession: "parent-1", origin: "subagent", createdAt: 123, delegationDepth: 1 };
  const first = [
    [header],
    [
      { type: "model/selection", data: { reasoningEffort: "low" } },
      { type: "assistant/message", data: { usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 10, totalTokens: 160 } } },
      { type: "tool/call", data: { name: "read" } },
    ],
    [
      { type: "assistant/message", data: { usage: { inputTokens: 20, cacheReadTokens: 80, outputTokens: 5, totalTokens: 105 } } },
      { type: "tool/call", data: { name: "read" } },
    ],
  ];
  // Add a final frame that gets cut off; its partial JSON must not break earlier usage.
  first.push([{ type: "assistant/message", data: { usage: { inputTokens: 999, cacheReadTokens: 999, outputTokens: 999, totalTokens: 2997 } } }]);
  writeSession("cwd-folder", "child-1", first, { truncated: true });
  writeSession("cwd-folder", "other-parent-child", [
    [{ type: "session", id: "child-2", parentSession: "parent-2", origin: "subagent" }],
    [{ type: "assistant/message", data: { usage: { inputTokens: 900, cacheReadTokens: 900, outputTokens: 900, totalTokens: 2700 } } }],
  ]);
  writeSession("cwd-folder", "root-session", [
    [{ type: "session", id: "root", cwd: "/work", origin: "user" }],
    [{ type: "assistant/message", data: { usage: { inputTokens: 800, cacheReadTokens: 800, outputTokens: 800, totalTokens: 2400 } } }],
  ]);
  const logPath = path.join(dshHome, "sessions", "cwd-folder", "cwd-folder", "child-1", "session.v4.jsonl.zstd");
  const decoded = decodeZstdFrames(fs.readFileSync(logPath));
  assert.equal(decoded.truncated, true);
  assert.match(decoded.buffer.toString("utf8"), /"parentSession":"parent-1"/);
  assert.match(decoded.buffer.toString("utf8"), /"inputTokens":100/);
  const full = decodeZstdFrames(sessionFrames([[{ type: "session", id: "whole" }]]));
  assert.equal(full.truncated, false);
  assert.match(full.buffer.toString("utf8"), /"id":"whole"/);
  const withDamage = Buffer.concat([sessionFrames([[{ type: "session", id: "whole" }]]), Buffer.from("28b52ffd2800010000", "hex")]);
  const kept = decodeZstdFrames(withDamage);
  assert.equal(kept.truncated, true, "a damaged last frame");
  assert.deepEqual(kept.buffer, full.buffer);
  const usage = collectSubagentUsage("parent-1", { dshHome });
  assert.equal(usage.count, 1);
  assert.equal(usage.truncated, 1);
  assert.equal(usage.requests, 2);
  assert.equal(usage.toolCalls, 2);
  assert.equal(usage.inputTokens, 120);
  assert.equal(usage.cachedTokens, 130);
  assert.equal(usage.outputTokens, 15);
  assert.equal(usage.totalTokens, 265);
  assert.equal(usage.longestRequestTokens, 150);
  assert.deepEqual(usage.efforts, ["low"]);
  assert.equal(usage.cost, tokenCost({ inputTokens: 120, cachedTokens: 130, outputTokens: 15 }));
  assert.equal(usage.missingUsage, 0);
  fs.mkdirSync(path.join(dshHome, "sessions", "cwd-folder", "skip-child", "child-3"), { recursive: true });
  const skipLog = path.join(dshHome, "sessions", "cwd-folder", "skip-child", "child-3", "session.v4.jsonl.zstd");
  fs.writeFileSync(skipLog, Buffer.concat([
    skippableFrame(Buffer.from("ignored")),
    zstdCompressSync(Buffer.from(JSON.stringify({ ...header, id: "child-3" }) + "\n")),
    skippableFrame(Buffer.alloc(0)),
    zstdCompressSync(Buffer.from(JSON.stringify({
      type: "assistant/message",
      data: { usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } },
    }) + "\n")),
  ]));
  const skipped = collectSubagentUsage("parent-1", { dshHome });
  assert.equal(skipped.count, 2);
  assert.equal(skipped.truncated, 1);
  assert.equal(skipped.inputTokens, 125);
  const damagedDir = path.join(dshHome, "sessions", "cwd-folder", "damaged-child", "child-4");
  fs.mkdirSync(damagedDir, { recursive: true });
  const damagedHeader = { type: "session", id: "child-4", parentSession: "parent-damaged" };
  fs.writeFileSync(path.join(damagedDir, "session.v4.jsonl.zstd"), Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify(damagedHeader) + "\n")),
    Buffer.from("damaged tail"),
  ]));
  const damaged = collectSubagentUsage("parent-damaged", { dshHome });
  assert.equal(damaged.count, 1);
  assert.equal(damaged.truncated, 1);
  assert.deepEqual(collectSubagentUsage("nobody", { dshHome }), {
    requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0,
    toolCalls: 0, missingUsage: 0, longestRequestTokens: 0, firstRequestTokens: 0,
    efforts: [], cost: 0, count: 0, unreadable: 0, truncated: 0,
  });
});

test("parseSessionLog reads header, usage, tool calls, efforts and missing usage", () => {
  const part = parseSessionLog([
    { type: "session", id: "child-1", cwd: "/work", parentSession: "parent-1", origin: "subagent", createdAt: 123, delegationDepth: 1 },
    { type: "model/selection", data: { reasoningEffort: "low" } },
    { type: "assistant/message", data: { usage: { inputTokens: 10, cacheReadTokens: 5, outputTokens: 2, totalTokens: 17 } } },
    { type: "assistant/message", data: {} },
    { type: "tool/call", data: { name: "read" } },
    "broken line",
  ].map(event => typeof event === "string" ? event : JSON.stringify(event)).join("\n"));
  assert.equal(part.id, "child-1");
  assert.equal(part.parentSession, "parent-1");
  assert.equal(part.origin, "subagent");
  assert.equal(part.createdAt, 123);
  assert.equal(part.requests, 2);
  assert.equal(part.missingUsage, 1);
  assert.equal(part.inputTokens, 10);
  assert.equal(part.cachedTokens, 5);
  assert.equal(part.outputTokens, 2);
  assert.equal(part.totalTokens, 17);
  assert.equal(part.toolCalls, 1);
  assert.equal(part.longestRequestTokens, 15);
  assert.deepEqual(part.efforts, ["low"]);
});

test("combineUsageParts totals main, scout and children and marks missing child logs", () => {
  const main = {
    requests: 2, inputTokens: 100, cachedTokens: 50, outputTokens: 10, totalTokens: 160,
    toolCalls: 3, missingUsage: 0, longestRequestTokens: 150, firstRequestTokens: 150,
    efforts: ["high"], cost: tokenCost({ inputTokens: 100, cachedTokens: 50, outputTokens: 10 }),
  };
  const scout = {
    status: "ok", requests: 1, inputTokens: 30, cachedTokens: 10, outputTokens: 5, totalTokens: 45,
    toolCalls: 1, missingUsage: 0, longestRequestTokens: 40, firstRequestTokens: 40,
    efforts: ["low"], cost: tokenCost({ inputTokens: 30, cachedTokens: 10, outputTokens: 5 }),
  };
  const children = {
    count: 2, requests: 3, inputTokens: 60, cachedTokens: 40, outputTokens: 8, totalTokens: 108,
    toolCalls: 4, missingUsage: 1, longestRequestTokens: 80, efforts: ["low"], unreadable: 0,
    cost: tokenCost({ inputTokens: 60, cachedTokens: 40, outputTokens: 8 }),
  };
  assert.equal(missingChildLogsFor(2, children), 0);
  assert.equal(missingChildLogsFor(3, children), 1);
  assert.equal(missingChildLogsFor(1, null), 1);
  assert.equal(missingChildLogsFor(0, null), 0);
  assert.equal(missingChildLogsFor(1, { ...children, count: 0, unreadable: 1 }), 1);
  const combined = combineUsageParts({ main, scout, children });
  assert.equal(combined.requests, 6);
  assert.equal(combined.inputTokens, 190);
  assert.equal(combined.cachedTokens, 100);
  assert.equal(combined.outputTokens, 23);
  assert.equal(combined.totalTokens, 313);
  assert.equal(combined.toolCalls, 8);
  assert.equal(combined.cost, tokenCost({ inputTokens: 190, cachedTokens: 100, outputTokens: 23 }));
  assert.equal(combined.longestRequestTokens, 150);
  assert.equal(combined.missingUsage, 1);
  const missing = combineUsageParts({ main, children, missingChildLogs: 2 });
  assert.equal(missing.missingUsage, 3);
  assert.equal(missing.cost, main.cost + children.cost);
});

test("tokenCost uses new input 1, cached input 0.1 and output 4 per token", () => {
  assert.equal(tokenCost({ inputTokens: 100, cachedTokens: 50, outputTokens: 10 }), 145);
  assert.equal(tokenCost({}), 0);
  const events = parseEvents(JSON.stringify({
    type: "status", phase: "step_end",
    usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 10, totalTokens: 160 },
  }));
  assert.equal(events.inputTokens, 100, "inputTokens from DSH excludes cached tokens");
  assert.equal(events.cost, 145);
  assert.equal(events.longestRequestTokens, 150);
});

test("compareWays compares cost with a bootstrap range and summarizeRuns averages cost", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10, cost: 100 },
    { task: "a", repeat: 0, way: "scout", status: "ok", right: true, totalTokens: 60, inputTokens: 30, seconds: 12, cost: 60 },
    { task: "b", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 200, inputTokens: 100, seconds: 20, cost: 200 },
    { task: "b", repeat: 0, way: "scout", status: "ok", right: true, totalTokens: 100, inputTokens: 50, seconds: 10, cost: 100 },
  ];
  const [comparison] = compareWays(runs, { ways: ["plain", "scout"] });
  const ratio = Math.sqrt((60 / 100) * (100 / 200));
  assert.ok(Math.abs(comparison.cost.change - (ratio - 1) * 100) < 1e-9);
  assert.ok(comparison.cost.low <= comparison.cost.change);
  assert.ok(comparison.cost.high >= comparison.cost.change);
  const summary = summarizeRuns([
    ...runs.filter(run => run.way === "plain"),
    { status: "ok", right: true, cachedTokens: 20, cost: 20, longestRequestTokens: 40, seconds: 1 },
  ]);
  assert.ok(Math.abs(summary.cost - (100 + 200 + 20) / 3) < 1e-9);
  assert.ok(Math.abs(summary.cachedTokens - 20 / 3) < 1e-9);
  assert.ok(Math.abs(summary.longestRequestTokens - 40 / 3) < 1e-9);
});

test("runFailure reports the 60-minute limit for feature tasks and 10 minutes otherwise", () => {
  const featureTask = { id: "f", feature: { delete: ["x"] }, test: "x.test.js" };
  assert.equal(taskTimeoutMs({ id: "q", answer: ["x"] }), 10 * 60 * 1000);
  assert.equal(taskTimeoutMs(featureTask), 60 * 60 * 1000);
  assert.deepEqual(
    runFailure({ timedOut: true, exitCode: null }, parseEvents(""), taskTimeoutMs(featureTask)),
    { status: "timeout", error: "timed out after 3600s" },
  );
  assert.deepEqual(
    runFailure({ timedOut: true, exitCode: null }, parseEvents("")),
    { status: "timeout", error: "timed out after 600s" },
  );
});

test("tasks use either test or tests, and feature prompts name every listed test file", () => {
  const base = { id: "t", prompt: "p" };
  const feature = { delete: ["src/x.js"] };
  assert.deepEqual(taskTestFiles({ test: "src/a.test.js" }), ["src/a.test.js"]);
  assert.deepEqual(taskTestFiles({ tests: ["src/a.test.js", "src/b.test.js"] }),
    ["src/a.test.js", "src/b.test.js"]);
  assert.equal(validateTaskDefinition({ ...base, feature, tests: ["src/a.test.js", "src/b.test.js"] }).id, "t");
  assert.equal(validateTaskDefinition({ ...base, bug: {}, test: "src/a.test.js" }).id, "t");
  assert.throws(() => validateTaskDefinition({ ...base, feature, test: "a.test.js", tests: ["a.test.js"] }),
    /only one of test or tests/);
  assert.throws(() => validateTaskDefinition({ ...base, feature, tests: [] }), /1 to 12/);
  assert.throws(() => validateTaskDefinition({
    ...base, feature, tests: Array.from({ length: 13 }, (_, index) => `src/t${index}.test.js`),
  }), /1 to 12/);
  assert.throws(() => validateTaskDefinition({
    ...base, feature, tests: ["src/a.test.js", "../escape.test.js"],
  }), /stay inside/);
  const tasks = loadTasks();
  const expected = {
    "symbol-tools": [
      "src/stage2-tools.test.js", "src/stage3-tools.test.js", "src/advanced-search.test.js",
      "src/changed-symbols.test.js", "src/code-graph.test.js", "src/find-files-server.test.js",
      "src/project-index.test.js",
    ],
    powershell: ["src/powershell.test.js", "src/ast-index.test.js", "src/symbol-map.test.js", "src/project-index.test.js"],
  };
  for (const [id, files] of Object.entries(expected)) {
    const task = tasks.find(item => item.id === id);
    assert.deepEqual(task.tests, files, id);
    assert.equal(task.test, undefined, id);
    for (const file of files) assert.ok(task.prompt.includes(file), `${id} prompt names ${file}`);
    assert.match(task.prompt, /must pass without being changed/);
  }
  for (const task of tasks.filter(item => item.bug)) {
    assert.equal(typeof task.test, "string", task.id);
    assert.equal(task.tests, undefined, task.id);
  }
});

test("failedTestFiles maps TAP failure locations to the listed files, including load errors", t => {
  const root = tempFolder(t, "hub-tap-parse-");
  const tapPath = (relPath, suffix) =>
    `C:\\\\Real\\\\Project\\\\${relPath.split("/").join("\\\\")}${suffix}`;
  const tap = [
    "TAP version 13",
    "# Subtest: a1",
    "ok 1 - a1",
    "# Subtest: b1",
    "not ok 2 - b1",
    "  ---",
    "  duration_ms: 1",
    `  location: '${tapPath("src/b.test.js", ":3:4")}'`,
    "  ...",
    "# Subtest: c.test.js",
    "not ok 3 - c.test.js",
    "  ---",
    `  location: '${tapPath("src/c.test.js", ":1:1")}'`,
    "  ...",
    "1..3",
    "# pass 1",
    "# fail 2",
  ].join("\n");
  const failed = failedTestFiles(tap, root, ["src/a.test.js", "src/b.test.js", "src/c.test.js"]);
  assert.deepEqual([...failed].sort(), ["src/b.test.js", "src/c.test.js"]);
});

test("compareWays resamples repeats inside tasks so noisy repeats widen the range", () => {
  const runs = [];
  for (const task of ["a", "b"]) {
    [100, 100, 100, 100].forEach((value, repeat) => runs.push({
      task, repeat, way: "plain", status: "ok", right: true, totalTokens: value, seconds: 10,
    }));
    [40, 140, 40, 130].forEach((value, repeat) => runs.push({
      task, repeat, way: "few", status: "ok", right: true, totalTokens: value, seconds: 10,
    }));
  }
  const [comparison] = compareWays(runs, { ways: ["plain", "few"] });
  assert.ok(Math.abs(comparison.totalTokens.change - (-12.5)) < 1e-9);
  assert.ok(comparison.totalTokens.high > 0, JSON.stringify(comparison.totalTokens));
  assert.ok(comparison.totalTokens.high - comparison.totalTokens.low > 20, JSON.stringify(comparison.totalTokens));
});

test("compareWays medianSeconds uses paired log ratios instead of per-way medians", () => {
  const runs = [];
  [1, 2, 10].forEach((ratio, index) => {
    runs.push({ task: `t${index}`, repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, seconds: 10 });
    runs.push({ task: `t${index}`, repeat: 0, way: "few", status: "ok", right: true, totalTokens: 100, seconds: 10 * ratio });
  });
  const [oneRepeat] = compareWays(runs, { ways: ["plain", "few"] });
  assert.ok(Math.abs(oneRepeat.medianSeconds.change - 100) < 1e-9, JSON.stringify(oneRepeat.medianSeconds));
  const geometric = Math.exp(Math.log(1 * 2 * 10) / 3);
  assert.ok(Math.abs(oneRepeat.seconds.change - (geometric - 1) * 100) < 1e-9);
  const noisy = [];
  for (const task of ["a", "b"]) {
    for (const [repeat, baseline, candidate] of [[0, 10, 10], [1, 10, task === "a" ? 100 : 10]]) {
      noisy.push({ task, repeat, way: "plain", status: "ok", right: true, totalTokens: 100, seconds: baseline });
      noisy.push({ task, repeat, way: "few", status: "ok", right: true, totalTokens: 100, seconds: candidate });
    }
  }
  const [twoRepeats] = compareWays(noisy, { ways: ["plain", "few"] });
  assert.ok(twoRepeats.seconds.change > 100);
  assert.ok(Math.abs(twoRepeats.medianSeconds.change) < 1e-9, JSON.stringify(twoRepeats.medianSeconds));
  assert.ok(twoRepeats.medianSeconds.low <= 0 && twoRepeats.medianSeconds.high >= 0,
    JSON.stringify(twoRepeats.medianSeconds));
});

test("pairedRuns leaves out a pair when any selected way has incomplete usage", () => {
  const paired = pairedRuns([
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100 },
    { task: "a", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 50, children: { truncated: 1 } },
    { task: "b", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 200 },
    { task: "b", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 100 },
  ], ["plain", "few"]);
  assert.deepEqual(paired.runs.map(run => `${run.task}/${run.way}`), ["b/plain", "b/few"]);
  assert.equal(paired.leftOut, 1);
});

test("compareWays forms pairs per comparison so a third way failure keeps other repeats", () => {
  const runs = [
    { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, seconds: 10 },
    { task: "a", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 50, seconds: 10 },
    { task: "a", repeat: 0, way: "all", status: "ok", right: true, totalTokens: 80, seconds: 10 },
    { task: "a", repeat: 1, way: "plain", status: "ok", right: true, totalTokens: 100, seconds: 10 },
    { task: "a", repeat: 1, way: "few", status: "ok", right: true, totalTokens: 100, seconds: 10 },
    { task: "a", repeat: 1, way: "all", status: "failed", totalTokens: 999, seconds: 99 },
  ];
  const comparisons = compareWays(runs, { ways: ["plain", "few", "all"] });
  const pair = comparisons.find(item => item.baseline === "plain" && item.candidate === "few");
  assert.ok(Math.abs(pair.totalTokens.change - (-25)) < 1e-9, JSON.stringify(pair.totalTokens));
  const withAll = comparisons.find(item => item.baseline === "plain" && item.candidate === "all");
  assert.ok(Math.abs(withAll.totalTokens.change - (-20)) < 1e-9, JSON.stringify(withAll.totalTokens));
});

test("compareWays excludes runs with missing, unreadable or cut-off child logs", () => {
  for (const extra of [
    { missingChildLogs: 1 },
    { children: { unreadable: 1 } },
    { children: { truncated: 1 } },
  ]) {
    const runs = [
      { task: "a", repeat: 0, way: "plain", status: "ok", right: true, totalTokens: 100, seconds: 10 },
      { task: "a", repeat: 0, way: "few", status: "ok", right: true, totalTokens: 50, seconds: 10, ...extra },
    ];
    const [comparison] = compareWays(runs, { ways: ["plain", "few"] });
    assert.equal(comparison.totalTokens.change, null, JSON.stringify(extra));
  assert.equal(comparison.rightPoints, null, JSON.stringify(extra));
  }
});

function captureConsole(callback) {
  const lines = [];
  const originalLog = console.log;
  const originalTable = console.table;
  console.log = (...args) => lines.push(args.map(String).join(" "));
  console.table = rows => lines.push(JSON.stringify(rows));
  try {
    callback();
  } finally {
    console.log = originalLog;
    console.table = originalTable;
  }
  return lines.join("\n");
}

test("printReport and printBugReport compare raw runs and count incomplete usage before pairing", () => {
  const ways = ["plain", "few", "all"];
  const before = totalTokens => ({ requests: 1, inputTokens: totalTokens, cachedTokens: 0, outputTokens: 0, totalTokens });
  const makeRun = (task, repeat, way, extra = {}) => ({
    task, repeat, way, status: "ok", right: true,
    totalTokens: 100, inputTokens: 50, cachedTokens: 10, outputTokens: 5,
    requests: 1, cost: 100, seconds: 10, longestRequestTokens: 50,
    beforeTest: before(100),
    ...extra,
  });
  const runs = [
    makeRun("a", 0, "plain"),
    makeRun("a", 0, "few", { totalTokens: 50, beforeTest: before(50) }),
    makeRun("a", 0, "all", { totalTokens: 80, beforeTest: before(80) }),
    makeRun("a", 1, "plain"),
    makeRun("a", 1, "few"),
    makeRun("a", 1, "all", { status: "failed", totalTokens: 999 }),
    makeRun("b", 0, "plain", { totalTokens: 200, beforeTest: before(200) }),
    makeRun("b", 0, "few", { totalTokens: 150, beforeTest: before(150) }),
    makeRun("b", 0, "all", { totalTokens: 90, children: { truncated: 1 } }),
  ];
  const tasks = [{ id: "a", bug: {} }];
  const options = { ways, repeats: 2, effort: "high", alibaba: false, long: false, parallel: 1 };
  const output = captureConsole(() => printReport(runs, tasks, options));
  const mainLine = output.split("\n").find(line => line.startsWith("few vs plain: total tokens"));
  assert.match(mainLine, /-25%/);
  const bugLine = output.split("\n").find(line => line.startsWith("few vs plain: before-test tokens"));
  assert.match(bugLine, /-25%/);
  const allSummary = output.split("\n").find(line => line.startsWith("all: right"));
  assert.match(allSummary, /1 incomplete usage/);
  assert.match(output, /Incomplete usage/);
  const bugOutput = captureConsole(() => printBugReport(runs, tasks, ways));
  const directBugLine = bugOutput.split("\n").find(line => line.startsWith("few vs plain: before-test tokens"));
  assert.match(directBugLine, /-25%/);
});

test("printBugReport averages every way over the same runs", () => {
  const makeRun = (repeat, way, totalTokens, extra = {}) => ({
    task: "a", repeat, way, status: "ok", right: true, totalTokens,
    beforeTest: { requests: 1, inputTokens: totalTokens, cachedTokens: 0, outputTokens: 0, totalTokens },
    ...extra,
  });
  const output = captureConsole(() => printBugReport([
    makeRun(0, "plain", 100), makeRun(0, "few", 100),
    // The expensive repeat failed in one way, so it must not count for the other way either.
    makeRun(1, "plain", 900), makeRun(1, "few", 900, { status: "failed" }),
  ], [{ id: "a", bug: {} }], ["plain", "few"]));
  assert.match(output, /^plain: before-test tokens 100,/m);
  assert.match(output, /^few: before-test tokens 100,/m);

  // A way that failed every time must not hide the comparison of the other two.
  const oneWayFailed = captureConsole(() => printBugReport([
    makeRun(0, "plain", 100), makeRun(0, "few", 50), makeRun(0, "all", 10, { status: "failed" }),
  ], [{ id: "a", bug: {} }], ["plain", "few", "all"]));
  assert.match(oneWayFailed, /^few vs plain: before-test tokens -50%/m);
});

test("summarizeRuns reports median time and keeps incomplete usage out of averages", () => {
  const summary = summarizeRuns([
    { status: "ok", right: true, totalTokens: 100, seconds: 10 },
    { status: "ok", right: true, totalTokens: 200, seconds: 30 },
    { status: "ok", right: false, totalTokens: 10, seconds: 90, missingChildLogs: 1 },
  ]);
  assert.equal(summary.runs, 3);
  assert.equal(summary.completed, 3);
  assert.equal(summary.incomplete, 1);
  assert.equal(summary.usable, 2);
  assert.equal(summary.totalTokens, 150);
  assert.equal(summary.medianSeconds, 20);
  assert.equal(summary.right, 2);
  assert.equal(summary.rightRate, 1);
  assert.equal(incompleteUsageReason({ children: { unreadable: 1 } }), "unreadable child logs 1");
  assert.equal(incompleteUsageReason({ children: { truncated: 2 } }), "cut-off child logs 2");
  assert.equal(hasIncompleteUsage({ status: "ok", children: { count: 1, unreadable: 0 } }), false);
});

test("the new report helpers still read run records saved by the old version", () => {
  const oldRecord = {
    task: "symbol-tools", way: "manager", repeat: 0, status: "ok", right: true, error: "",
    totalTokens: 100, inputTokens: 50, cachedTokens: 20, outputTokens: 10, requests: 2,
    cost: 100, seconds: 12, longestRequestTokens: 80, subagentCalls: 0, missingChildLogs: 0,
    children: {
      requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0,
      toolCalls: 0, missingUsage: 0, longestRequestTokens: 0, firstRequestTokens: 0,
      efforts: [], cost: 0, count: 0, unreadable: 0,
    },
    scout: null,
  };
  assert.equal(hasIncompleteUsage(oldRecord), false);
  const summary = summarizeRuns([oldRecord]);
  assert.equal(summary.incomplete, 0);
  assert.equal(summary.medianSeconds, 12);
  const [comparison] = compareWays([
    oldRecord,
    { ...oldRecord, way: "tips", totalTokens: 50, seconds: 24 },
  ], { ways: ["tips", "manager"] });
  assert.ok(Math.abs(comparison.totalTokens.change - 100) < 1e-9);
  assert.ok(Math.abs(comparison.medianSeconds.change - (-50)) < 1e-9);
  assert.equal(searchWayStats([oldRecord], "manager").usedSubagent, 0);
});

test("parseEvents accepts the session id on a session event or on the final event", () => {
  const fromSession = parseEvents(JSON.stringify({ type: "session", sessionId: "session-1" }));
  assert.equal(fromSession.sessionId, "session-1");
  const fromFinal = parseEvents(JSON.stringify({
    type: "final", sessionId: "session-2", reason: { kind: "completed" }, text: "done",
  }));
  assert.equal(fromFinal.sessionId, "session-2");
});

test("buildRunRecord saves the session id and includes scout tools and usage", () => {
  const events = parseEvents([
    { type: "session", sessionId: "main-session" },
    { type: "status", phase: "step_end", usage: { inputTokens: 10, cacheReadTokens: 5, outputTokens: 2, totalTokens: 17 } },
    { type: "tool_call", callId: "t", tool: "pwsh", input: { command: "node --test" } },
    { type: "status", phase: "step_end", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } },
    { type: "final", reason: { kind: "completed" }, text: "done" },
  ].map(event => JSON.stringify(event)).join("\n"));
  const mainPart = {
    requests: 2, inputTokens: 110, cachedTokens: 5, outputTokens: 12, totalTokens: 127,
    toolCalls: 1, missingUsage: 0, longestRequestTokens: 110, firstRequestTokens: 15,
    efforts: ["high"], cost: tokenCost({ inputTokens: 110, cachedTokens: 5, outputTokens: 12 }),
  };
  const scoutPart = {
    status: "ok", requests: 3, inputTokens: 40, cachedTokens: 20, outputTokens: 10, totalTokens: 70,
    toolCalls: 2, missingUsage: 0, cost: tokenCost({ inputTokens: 40, cachedTokens: 20, outputTokens: 10 }),
  };
  const children = { ...scoutPart, count: 0, unreadable: 0, truncated: 0 };
  const combined = combineUsageParts({ main: mainPart, scout: scoutPart, children });
  const record = buildRunRecord({
    task: { id: "t" }, way: "scout", repeat: 0, events, mainPart, scoutPart, children, combined,
    seconds: 5, withTools: true, subagentCalls: 0, missingChildLogs: 0,
    scoutToolNames: ["mcp__agent-hub__semantic_search", "mcp__agent-hub__hybrid_search"],
  });
  assert.equal(record.sessionId, "main-session");
  assert.deepEqual(record.unexpectedTools, ["mcp__agent-hub__semantic_search"]);
  assert.equal(record.beforeTest.requests, events.beforeTest.requests + 3);
  assert.equal(record.beforeTest.totalTokens, events.beforeTest.totalTokens + 70);
});

test("scoutNextAction fails the run when the scout failed and times out with no budget left", () => {
  assert.equal(scoutNextAction({ status: "failed", error: "boom" }, 1000), "failed");
  assert.equal(scoutNextAction({ status: "empty" }, 1000), "continue");
  assert.equal(scoutNextAction({ status: "ok" }, 0), "timeout");
  assert.equal(scoutNextAction({ status: "timeout" }, 1000), "timeout");
  assert.equal(scoutNextAction({ status: "timeout" }, -1), "timeout");
  assert.equal(scoutNextAction(null, 1), "continue");
});

test("manager runs collect children with a session id even without a subagent call", () => {
  assert.equal(shouldCollectChildren("manager", "session-1", 0), true);
  assert.equal(shouldCollectChildren("manager", null, 1), false);
  assert.equal(shouldCollectChildren("tips", "session-1", 1), true);
  assert.equal(shouldCollectChildren("tips", "session-1", 0), false);
  const runs = [
    { task: "a", way: "manager", status: "ok", right: true, cost: 100, subagentCalls: 1,
      children: { count: 1, truncated: 0 }, longestRequestTokens: 50, missingChildLogs: 0 },
    { task: "b", way: "manager", status: "ok", right: true, cost: 100, subagentCalls: 0,
      children: { count: 1, truncated: 0 }, longestRequestTokens: 70, missingChildLogs: 0 },
    { task: "c", way: "manager", status: "ok", right: true, cost: 100, subagentCalls: 0,
      children: { count: 0, truncated: 0 }, longestRequestTokens: 10, missingChildLogs: 0 },
    { task: "d", way: "manager", status: "ok", right: true, cost: 100, subagentCalls: 0,
      children: { count: 0, truncated: 1 }, longestRequestTokens: 10, missingChildLogs: 0 },
    { task: "e", way: "manager", status: "ok", right: true, cost: 100, subagentCalls: 0,
      children: { count: 0, truncated: 0 }, longestRequestTokens: 10, missingChildLogs: 4 },
    { task: "f", way: "manager", status: "failed", missingChildLogs: 9 },
  ];
  const stats = searchWayStats(runs, "manager");
  assert.equal(stats.runs, 3);
  assert.equal(stats.usedSubagent, 2);
  assert.equal(stats.longestMax, 70);
  assert.equal(stats.missingLogs, 4);
  const incompleteOnly = searchWayStats([runs[4]], "manager");
  assert.equal(incompleteOnly.runs, 0);
  assert.equal(incompleteOnly.missingLogs, 4);
});

test("cleanup keeps deleting other folders when one work folder fails and prints what is left", t => {
  const base = tempFolder(t, "hub-cleanup-");
  const realNodeModules = tempFolder(t, "hub-real-node-modules-");
  fs.mkdirSync(path.join(realNodeModules, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(realNodeModules, "pkg", "keep.txt"), "keep\n");
  for (const name of ["fixture", "state-0", "tmp-0", "judge-0", "work-0", "work-1"]) {
    fs.mkdirSync(path.join(base, name), { recursive: true });
  }
  fs.mkdirSync(path.join(base, "packages", "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(base, "packages", "node_modules", "pkg.txt"), "copy\n");
  fs.writeFileSync(path.join(base, "fixture", "a.txt"), "fixture\n");
  fs.writeFileSync(path.join(base, "state-0", "database"), "state\n");
  fs.writeFileSync(path.join(base, "tmp-0", "scratch"), "tmp\n");
  fs.writeFileSync(path.join(base, "judge-0", "judge"), "judge\n");
  for (const name of ["work-0", "work-1"]) {
    fs.symlinkSync(realNodeModules, path.join(base, name, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
  }
  const messages = [];
  const keepWork = path.join(base, "work-0");
  const keepWorkInput = process.platform === "win32" ? keepWork.toUpperCase() : keepWork;
  const outside = tempFolder(t, "hub-cleanup-outside-");
  fs.writeFileSync(path.join(outside, "keep.txt"), "outside\n");
  const calls = [];
  const key = value => process.platform === "win32"
    ? path.resolve(value).toLowerCase() : path.resolve(value);
  const left = cleanupTempFolders(base, [keepWorkInput, path.join(base, "work-1"), outside, base], {
    removeFolder: folder => {
      calls.push(folder);
      return key(folder) === key(keepWork) ? false : removeWorkFolder(folder);
    },
    log: message => messages.push(message),
  });
  assert.deepEqual(left.map(item => path.basename(item)), ["work-0"]);
  for (const name of ["packages", "fixture", "state-0", "tmp-0", "judge-0", "work-1"]) {
    assert.equal(fs.existsSync(path.join(base, name)), false, name);
  }
  assert.equal(fs.existsSync(keepWork), true);
  assert.equal(calls.some(folder => key(folder) === key(outside)), false);
  assert.equal(calls.some(folder => key(folder) === key(base)), false);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "outside\n");
  assert.equal(fs.readFileSync(path.join(realNodeModules, "pkg", "keep.txt"), "utf8"), "keep\n");
  assert.ok(messages.some(message => message.includes(keepWork)), JSON.stringify(messages));
  const cleanBase = tempFolder(t, "hub-cleanup-ok-");
  fs.mkdirSync(path.join(cleanBase, "packages"), { recursive: true });
  assert.deepEqual(cleanupTempFolders(cleanBase, []), []);
  assert.equal(fs.existsSync(cleanBase), false);
});
