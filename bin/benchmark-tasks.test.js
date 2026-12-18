import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareWays,
  credentialsOnlyPatch,
  isWorkFile,
  judgeAnswer,
  linkNodeModules,
  pairedRuns,
  parseEvents,
  parseOptions,
  plantBug,
  removeNodeModulesLink,
  restoreOriginalFile,
  restoreWorkFolder,
  rotatedWays,
  runFailure,
  summarizeRuns,
  unexpectedLookupTools,
} from "./benchmark-tasks.js";
import { HUB_ROOT } from "../src/config.js";

function tempFolder(t, prefix) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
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

test("a final event with another reason fails the run with that kind", () => {
  const events = parseEvents(JSON.stringify({
    type: "final", reason: { kind: "max_steps" }, text: "partial answer",
  }));
  assert.equal(events.finalReason, "max_steps");
  const failure = runFailure({ timedOut: false, exitCode: 0 }, events);
  assert.equal(failure.status, "failed");
  assert.match(failure.error, /max_steps/);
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

test("isWorkFile leaves out bin/benchmark-* and other excluded paths", () => {
  for (const relPath of [
    "bin/benchmark-tasks.js", "bin/benchmark-tasks.json", "bin/benchmark-relevance.json",
    "bin/benchmark-search.js", ".git/config",
  ]) {
    assert.equal(isWorkFile(relPath), false, relPath);
  }
  for (const relPath of ["bin/hub.js", "src/advanced-search.js"]) {
    assert.equal(isWorkFile(relPath), true, relPath);
  }
});

test("parseOptions uses the defaults and rejects wrong values", () => {
  assert.deepEqual(parseOptions([]), {
    run: false, alibaba: false, repeats: 2, effort: "high", only: null, ways: ["plain", "few"], parallel: 3,
  });
  assert.deepEqual(
    parseOptions(["--run", "--alibaba", "--repeats", "3", "--effort", " low ",
      "--only", "a, b,a", "--ways", " all, few, plain ", "--parallel", "2"]),
    { run: true, alibaba: true, repeats: 3, effort: "low", only: ["a", "b"], ways: ["all", "few", "plain"], parallel: 2 },
  );
  for (const args of [
    ["--repeats", "0"], ["--repeats", "abc"], ["--effort", ""], ["--only", ","],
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
