import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolCounter } from "./tool-counter.js";
import {
  COVERAGE_NOTE,
  MAX_CALL_LOG_LINE_BYTES,
  REPORT_VERSION,
  formatStatsReport,
  parseSince,
  readCallMetrics,
} from "./report.js";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (offsetMs) => new Date(NOW - offsetMs).toISOString();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeState(t, lines = []) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-metrics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "logs"), { recursive: true });
  const logPath = join(dir, "logs", "calls.jsonl");
  const raw = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
  writeFileSync(logPath, lines.length ? raw + "\n" : "");
  return { dir, logPath };
}

test("parseSince handles fixed ranges, all, whitespace/case and rejects invalid input clearly", () => {
  assert.equal(parseSince("1h", { now: NOW }), NOW - HOUR);
  assert.equal(parseSince("24h", { now: NOW }), NOW - DAY);
  assert.equal(parseSince("7d", { now: NOW }), NOW - 7 * DAY);
  assert.equal(parseSince("30d", { now: NOW }), NOW - 30 * DAY);
  assert.equal(parseSince(" 24H ", { now: NOW }), NOW - DAY);
  assert.equal(parseSince("2h", { now: NOW }), NOW - 2 * HOUR);
  assert.equal(parseSince("all", { now: NOW }), null);
  assert.equal(parseSince(" ALL ", { now: NOW }), null);
  assert.equal(parseSince(undefined, { now: NOW }), null);
  for (const bad of ["", " ", "0h", "0d", "-1h", "1.5h", "1m", "7w", "24", "all day", null, 42, {}, []]) {
    assert.throws(
      () => parseSince(bad, { now: NOW }),
      (err) => err instanceof Error && /Invalid since range/.test(err.message) && /24h/.test(err.message) && /all/.test(err.message),
      String(bad),
    );
  }
  assert.throws(() => parseSince("1h", { now: NaN }), /now must be a finite/);
  assert.throws(() => parseSince("1h", { now: "today" }), /now must be a finite/);
});

test("missing logs produce a zero summary with explicit incomplete coverage", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-metrics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = readCallMetrics({ stateDir: dir, now: NOW });
  assert.equal(summary.v, REPORT_VERSION);
  assert.equal(summary.range, "all");
  assert.equal(summary.cutoff, null);
  assert.equal(summary.calls, 0);
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 0);
  assert.equal(summary.cancelled, 0);
  assert.equal(summary.timedOut, 0);
  assert.equal(summary.refused, 0);
  assert.equal(summary.totalDurationMs, 0);
  assert.equal(summary.averageDurationMs, 0);
  assert.equal(summary.outputChars, 0);
  assert.equal(summary.workerReused, 0);
  assert.deepEqual(summary.toolCounts, { hub: 0, other: 0, unknown: 0 });
  assert.equal(summary.coverage.callsWithToolCounts, 0);
  assert.equal(summary.coverage.callsWithoutToolCounts, 0);
  assert.equal(summary.coverage.complete, false);
  assert.equal(summary.coverage.logTruncated, false);
  assert.match(summary.coverage.note, /not machine-wide tool usage/i);
  assert.match(summary.coverage.note, /legacy/i);
  assert.deepEqual(summary.byAgent, {});
});

function aggregateRecords() {
  return [
    { id: "1", at: iso(30 * 60 * 1000), caller: "claude", agent: "claude", depth: 0, cwd: "C:\\secret\\cwd", prompt: "TOP SECRET PROMPT", readOnly: true, ms: 1000, exitCode: 0, timedOut: false, outputChars: 100 },
    { id: "2", at: iso(45 * 60 * 1000), agent: "claude", ms: 500, exitCode: null, timedOut: true, outputChars: 20, prompt: "SECOND SECRET" },
    { id: "3", at: iso(30 * 60 * 1000), agent: "codex", ms: 2000, exitCode: null, failed: true, error: "SECRET ERROR TEXT", worker: 1234, reused: true, outputChars: 300, toolCounts: { v: 1, hub: 1, other: 2, unknown: 1 }, tokens: { v: 1, newInput: 1200, cached: 50, generated: 7 }, prompt: "THIRD SECRET" },
    { id: "4", at: iso(10 * 60 * 1000), agent: "claude", ms: 100, exitCode: null, cancelled: true, failed: true, timedOut: true, outputChars: 0, toolCounts: { v: 1, hub: 1, other: 1, unknown: 0 } },
    { id: "5", at: iso(5 * 60 * 1000), agent: "codex", ms: 300, exitCode: 1, timedOut: false, outputChars: 10, toolCounts: { v: 1, hub: 2, other: 0, unknown: 0 }, tokens: { v: 1, newInput: 34, cached: 2, generated: 1 }, error: "EXIT SECRET" },
    { id: "6", at: iso(1 * 60 * 1000), agent: "claude", ms: 0, exitCode: null, refused: "SECRET REFUSAL", outputChars: 0, prompt: "SIXTH SECRET" },
    { id: "old", at: iso(3 * DAY), agent: "claude", ms: 9999, exitCode: 0, outputChars: 999, prompt: "OLD SECRET", toolCounts: { v: 1, hub: 9, other: 9, unknown: 9 } },
  ];
}

test("aggregates legacy and new records with since filtering, outcomes, per-agent breakdown and privacy", (t) => {
  const { dir } = makeState(t, aggregateRecords());
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  assert.equal(summary.v, 1);
  assert.equal(summary.range, "24h");
  assert.equal(summary.cutoff, NOW - DAY);
  assert.equal(summary.calls, 6);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.cancelled, 1);
  assert.equal(summary.timedOut, 1);
  assert.equal(summary.refused, 1);
  assert.equal(summary.completed + summary.failed + summary.cancelled + summary.timedOut + summary.refused, summary.calls);
  assert.equal(summary.totalDurationMs, 3900);
  assert.equal(summary.averageDurationMs, 650);
  assert.equal(summary.outputChars, 430);
  assert.equal(summary.workerReused, 1);
  assert.deepEqual(summary.toolCounts, { hub: 4, other: 3, unknown: 1 });
  assert.equal(summary.coverage.callsWithToolCounts, 3);
  assert.equal(summary.coverage.callsWithoutToolCounts, 3);
  assert.equal(summary.coverage.complete, false);
  assert.equal(summary.coverage.logTruncated, false);
  assert.equal(summary.coverage.note, COVERAGE_NOTE);
  assert.match(summary.coverage.note, /not machine-wide tool usage/i);
  assert.match(summary.coverage.note, /legacy/i);
  assert.deepEqual(Object.keys(summary.byAgent), ["claude", "codex"]);

  const claude = summary.byAgent.claude;
  assert.deepEqual(claude, {
    calls: 4,
    completed: 1,
    failed: 0,
    cancelled: 1,
    timedOut: 1,
    refused: 1,
    totalDurationMs: 1600,
    averageDurationMs: 400,
    outputChars: 120,
    workerReused: 0,
    toolCounts: { hub: 1, other: 1, unknown: 0 },
    tokens: { newInput: 0, cached: 0, generated: 0 },
    // The refused call never ran, so its tokens are not missing.
    coverage: { callsWithToolCounts: 1, callsWithoutToolCounts: 3, complete: false, callsWithTokens: 0, callsWithoutTokens: 3 },
  });
  const codex = summary.byAgent.codex;
  assert.deepEqual(codex, {
    calls: 2,
    completed: 0,
    failed: 2,
    cancelled: 0,
    timedOut: 0,
    refused: 0,
    totalDurationMs: 2300,
    averageDurationMs: 1150,
    outputChars: 310,
    workerReused: 1,
    toolCounts: { hub: 3, other: 2, unknown: 1 },
    tokens: { newInput: 1234, cached: 52, generated: 8 },
    coverage: { callsWithToolCounts: 2, callsWithoutToolCounts: 0, complete: true, callsWithTokens: 2, callsWithoutTokens: 0 },
  });

  const all = readCallMetrics({ stateDir: dir, since: "all", now: NOW });
  assert.equal(all.range, "all");
  assert.equal(all.cutoff, null);
  assert.equal(all.calls, 7);
  assert.equal(all.completed, 2);
  assert.equal(all.totalDurationMs, 13899);
  assert.equal(all.outputChars, 1429);
  assert.deepEqual(all.toolCounts, { hub: 13, other: 12, unknown: 10 });
  assert.equal(all.coverage.callsWithToolCounts, 4);
  assert.equal(all.coverage.callsWithoutToolCounts, 3);
  assert.equal(all.coverage.complete, false);

  const viaCutoff = readCallMetrics({ stateDir: dir, since: parseSince("24h", { now: NOW }), now: NOW });
  assert.equal(viaCutoff.range, "custom");
  assert.equal(viaCutoff.cutoff, NOW - DAY);
  assert.equal(viaCutoff.calls, 6);
  const viaNull = readCallMetrics({ stateDir: dir, since: null, now: NOW });
  assert.equal(viaNull.calls, 7);

  const serialized = JSON.stringify(summary);
  for (const secret of ["TOP SECRET PROMPT", "SECOND SECRET", "THIRD SECRET", "SECRET ERROR TEXT", "EXIT SECRET", "SECRET REFUSAL", "OLD SECRET", "C:\\secret\\cwd", dir]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const forbiddenKeys = new Set(["prompt", "prompts", "cwd", "command", "commands", "error", "errors", "input", "args", "output", "records", "caller", "id"]);
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        assert.equal(forbiddenKeys.has(key), false, `unexpected key ${key}`);
        walk(nested);
      }
    }
  };
  walk(summary);
});

test("time filters include the cutoff boundary and accept Date cutoffs", (t) => {
  const lines = [
    { at: iso(24 * HOUR + 1), agent: "claude", ms: 1, exitCode: 0 },
    { at: iso(24 * HOUR), agent: "claude", ms: 2, exitCode: 0 },
    { at: iso(24 * HOUR - 1), agent: "claude", ms: 4, exitCode: 0 },
  ];
  const { dir } = makeState(t, lines);
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  assert.equal(summary.calls, 2);
  assert.equal(summary.totalDurationMs, 6);
  const byDate = readCallMetrics({ stateDir: dir, since: new Date(NOW - 24 * HOUR), now: NOW });
  assert.equal(byDate.calls, 2);
  assert.equal(byDate.range, "custom");
});

test("outcomes are exclusive and only valid toolCounts v1 contribute to coverage and tool totals", (t) => {
  const lines = [
    { at: iso(12000), agent: "tester", ms: 10, exitCode: null, reused: false, worker: 77, outputChars: 5, timedOut: false },
    { at: iso(11000), agent: "tester", ms: 20, timedOut: true, failed: true, reused: true, worker: 77 },
    { at: iso(10000), agent: "tester", ms: 30, cancelled: true, failed: true },
    { at: iso(9000), agent: "tester", ms: 40, refused: true },
    { at: iso(8000), agent: "tester", ms: 50, exitCode: 0 },
    { at: iso(7000), agent: "tester", ms: 60, exitCode: 2 },
    { at: iso(6000), agent: "tester", ms: 70, toolCounts: { v: 2, hub: 9, other: 9, unknown: 9 } },
    { at: iso(5000), agent: "tester", ms: 80, toolCounts: { v: 1, hub: -1, other: 0, unknown: 0 } },
    { at: iso(4000), agent: "tester", ms: 90, toolCounts: { v: 1, hub: 1.5, other: 0, unknown: 0 } },
    { at: iso(3000), agent: "tester", ms: 100, toolCounts: "bad" },
    { at: iso(2000), agent: "tester", ms: 110, toolCounts: { v: 1, hub: 2, other: 3, unknown: 4 } },
    { at: iso(1000), agent: "tester", ms: 120, failed: true },
  ];
  const { dir } = makeState(t, lines);
  const summary = readCallMetrics({ stateDir: dir, now: NOW });
  assert.equal(summary.calls, 12);
  assert.equal(summary.completed, 7);
  assert.equal(summary.failed, 2);
  assert.equal(summary.timedOut, 1);
  assert.equal(summary.cancelled, 1);
  assert.equal(summary.refused, 1);
  assert.equal(summary.totalDurationMs, 780);
  assert.equal(summary.averageDurationMs, 65);
  assert.equal(summary.outputChars, 5);
  assert.equal(summary.workerReused, 1);
  assert.deepEqual(summary.toolCounts, { hub: 2, other: 3, unknown: 4 });
  assert.equal(summary.coverage.callsWithToolCounts, 1);
  assert.equal(summary.coverage.callsWithoutToolCounts, 11);
  assert.equal(summary.coverage.complete, false);
  assert.equal(summary.byAgent.tester.coverage.complete, false);
});

test("malformed lines, invalid records and overlong lines are ignored safely", (t) => {
  const good = { at: iso(3000), agent: "claude", ms: 10, exitCode: 0, outputChars: 2, toolCounts: { v: 1, hub: 1, other: 0, unknown: 0 } };
  const good2 = { at: iso(2000), agent: "codex", ms: 20, exitCode: 0, outputChars: 3 };
  const big = JSON.stringify({ at: iso(1000), agent: "claude", ms: 5, prompt: "x".repeat(MAX_CALL_LOG_LINE_BYTES + 100) });
  const raw = [
    "",
    "{not json",
    "42",
    "\"text\"",
    "null",
    "[]",
    JSON.stringify({ at: iso(3000), ms: 1 }),
    JSON.stringify({ at: iso(3000), agent: "   ", ms: 1 }),
    JSON.stringify({ agent: "claude", ms: 1 }),
    JSON.stringify({ agent: "claude", at: "not-a-time", ms: 1 }),
    JSON.stringify(good),
    big,
    JSON.stringify(good2),
    "   ",
  ].join("\n") + "\n";
  const { dir, logPath } = makeState(t);
  writeFileSync(logPath, raw);
  const summary = readCallMetrics({ stateDir: dir, now: NOW });
  assert.equal(summary.calls, 2);
  assert.equal(summary.completed, 2);
  assert.equal(summary.totalDurationMs, 30);
  assert.equal(summary.outputChars, 5);
  assert.deepEqual(summary.toolCounts, { hub: 1, other: 0, unknown: 0 });
  assert.equal(summary.coverage.callsWithToolCounts, 1);
  assert.equal(summary.coverage.callsWithoutToolCounts, 1);
  assert.equal(readFileSync(logPath, "utf8"), raw, "reading is observational");
});

test("maxBytes reads only the newest tail, handles boundaries and mid-line cuts, and marks truncation", (t) => {
  const lines = [1, 2, 3, 4].map((value) => JSON.stringify({
    at: iso(value * 1000),
    agent: "claude",
    ms: value,
    exitCode: 0,
    toolCounts: { v: 1, hub: value, other: 0, unknown: 0 },
  }));
  const raw = lines.join("\n") + "\n";
  const { dir, logPath } = makeState(t);
  writeFileSync(logPath, raw);

  const full = readCallMetrics({ stateDir: dir, now: NOW, maxBytes: Buffer.byteLength(raw) });
  assert.equal(full.calls, 4);
  assert.equal(full.coverage.logTruncated, false);
  assert.equal(full.coverage.note, COVERAGE_NOTE);

  const lastTwoBytes = Buffer.byteLength(lines[2] + "\n" + lines[3] + "\n");
  const exact = readCallMetrics({ stateDir: dir, now: NOW, maxBytes: lastTwoBytes });
  assert.equal(exact.calls, 2);
  assert.equal(exact.totalDurationMs, 7);
  assert.deepEqual(exact.toolCounts, { hub: 7, other: 0, unknown: 0 });
  assert.equal(exact.coverage.logTruncated, true);
  assert.match(exact.coverage.note, /capped at the last \d+ bytes/);

  const midLine = readCallMetrics({ stateDir: dir, now: NOW, maxBytes: lastTwoBytes - 5 });
  assert.equal(midLine.calls, 1);
  assert.equal(midLine.totalDurationMs, 4);
  assert.deepEqual(midLine.toolCounts, { hub: 4, other: 0, unknown: 0 });
  assert.equal(midLine.coverage.logTruncated, true);

  const zero = readCallMetrics({ stateDir: dir, now: NOW, maxBytes: 0 });
  assert.equal(zero.calls, 0);
  assert.equal(zero.coverage.logTruncated, true);
  assert.match(zero.coverage.note, /0 bytes/);
  assert.equal(readFileSync(logPath, "utf8"), raw, "reading is observational");
});

test("invalid report options fail clearly", (t) => {
  const { dir } = makeState(t);
  assert.throws(() => readCallMetrics(null), /options object/);
  assert.throws(() => readCallMetrics({ stateDir: "" }), /stateDir/);
  assert.throws(() => readCallMetrics({ stateDir: dir, maxBytes: -1 }), /maxBytes/);
  assert.throws(() => readCallMetrics({ stateDir: dir, maxBytes: 1.5 }), /maxBytes/);
  assert.throws(() => readCallMetrics({ stateDir: dir, maxBytes: "1024" }), /maxBytes/);
  assert.throws(() => readCallMetrics({ stateDir: dir, since: "bogus", now: NOW }), /Invalid since range/);
  assert.throws(() => readCallMetrics({ stateDir: dir, since: NaN, now: NOW }), /since cutoff/);
  assert.throws(() => readCallMetrics({ stateDir: dir, since: {}, now: NOW }), /since must be a range/);
  assert.throws(() => readCallMetrics({ stateDir: dir, now: NaN }), /now must be a finite/);
});

test("per-agent buckets stay bounded and still account for every call in the overflow bucket", (t) => {
  const lines = Array.from({ length: 300 }, (_, index) => ({
    at: iso(index * 1000),
    agent: `agent-${String(index).padStart(3, "0")}`,
    ms: 1,
    exitCode: 0,
    toolCounts: { v: 1, hub: 1, other: 0, unknown: 0 },
  }));
  const { dir } = makeState(t, lines);
  const summary = readCallMetrics({ stateDir: dir, now: NOW });
  assert.equal(summary.calls, 300);
  assert.equal(Object.keys(summary.byAgent).length, 256);
  assert.ok(summary.byAgent["(other)"]);
  assert.equal(summary.byAgent["(other)"].calls, 45);
  const agentCalls = Object.values(summary.byAgent).reduce((sum, agent) => sum + agent.calls, 0);
  assert.equal(agentCalls, 300);
  assert.equal(summary.toolCounts.hub, 300);
});

test("formatStatsReport is concise, deterministic and states coverage caveats and missing counts", (t) => {
  const { dir } = makeState(t, aggregateRecords());
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  const text = formatStatsReport(summary);
  assert.equal(formatStatsReport(summary), text);
  assert.equal(formatStatsReport(JSON.parse(JSON.stringify(summary))), text);
  assert.ok(text.includes("Agent Hub observed statistics (range: 24h)"));
  assert.match(text, /not machine-wide tool usage/i);
  assert.match(text, /legacy/i);
  assert.ok(text.includes("Tool count coverage: 3 of 6 calls have tool counts; 3 missing (incomplete coverage — legacy records may lack tool counts)."));
  assert.ok(text.includes("Tools (observed): hub 4 | other 3 | unknown 1"));
  assert.ok(text.includes("Calls: 6 total | completed 1 | failed 2 | timedOut 1 | cancelled 1 | refused 1"));
  assert.ok(text.includes("Duration: 3900 ms total | 650 ms average"));
  assert.ok(text.includes("Output: 430 chars | worker reuse: 1"));
  assert.ok(text.includes("By agent:"));
  assert.ok(text.indexOf("  claude:") >= 0 && text.indexOf("  claude:") < text.indexOf("  codex:"));
  const claudeLine = text.split("\n").find((line) => line.trim().startsWith("claude:"));
  for (const part of [
    "calls 4", "completed 1", "failed 0", "timedOut 1", "cancelled 1", "refused 1",
    "duration 1600 ms (400 ms avg)", "output 120 chars", "worker reuse 0",
    "tools hub 1, other 1, unknown 0",
    "tool coverage 1 of 4 calls have tool counts; 3 missing (incomplete coverage — legacy records may lack tool counts).",
  ]) assert.ok(claudeLine.includes(part), part);
  const codexLine = text.split("\n").find((line) => line.trim().startsWith("codex:"));
  for (const part of [
    "calls 2", "completed 0", "failed 2", "duration 2300 ms (1150 ms avg)",
    "output 310 chars", "worker reuse 1", "tools hub 3, other 2, unknown 1",
    "tool coverage 2 of 2 calls have tool counts; 0 missing (complete for the included calls).",
  ]) assert.ok(codexLine.includes(part), part);

  const emptyDir = mkdtempSync(join(tmpdir(), "agent-hub-metrics-"));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const empty = formatStatsReport(readCallMetrics({ stateDir: emptyDir, since: "1h", now: NOW }));
  assert.ok(empty.includes("Tool count coverage: no calls in range."));
  assert.ok(empty.includes("By agent: none"));

  const custom = formatStatsReport({ ...summary, range: "custom", cutoff: NOW });
  assert.ok(custom.includes("range: custom; since 2026-12-21T12:00:00.000Z"));
  assert.throws(() => formatStatsReport(null), /summary object/);
});

test("formatting a truncated log shows the truncation caveat and complete coverage for new records", (t) => {
  const lines = [1, 2].map((value) => JSON.stringify({
    at: iso(value * 1000),
    agent: "codex",
    ms: value * 10,
    exitCode: 0,
    outputChars: value,
    toolCounts: { v: 1, hub: value, other: 0, unknown: 0 },
  }));
  const raw = lines.join("\n") + "\n";
  const { dir } = makeState(t);
  writeFileSync(join(dir, "logs", "calls.jsonl"), raw);
  const summary = readCallMetrics({ stateDir: dir, now: NOW, maxBytes: Buffer.byteLength(lines[1] + "\n") });
  assert.equal(summary.calls, 1);
  assert.equal(summary.coverage.complete, true);
  const text = formatStatsReport(summary);
  assert.ok(text.includes("Log read: truncated to the newest bytes; older calls are not included."));
  assert.ok(text.includes("Tool count coverage: 1 of 1 calls have tool counts; 0 missing (complete for the included calls)."));
  assert.match(text, /capped at the last \d+ bytes/);
});

test("tool counter snapshots merge into versioned log records and round-trip through the report", (t) => {
  const counter = createToolCounter();
  counter.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "mcp__agent-hub__find_files" }] } });
  counter.observe("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Read" }] } });
  counter.observe("agy", { event: "step_update", step_update: { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "pipeline" } });
  const snapshot = counter.snapshot();
  const record = {
    id: "call-1",
    at: iso(1000),
    caller: "claude",
    agent: "claude",
    ms: 123,
    exitCode: 0,
    outputChars: 45,
    reused: false,
    worker: null,
    toolCounts: { v: 1, ...snapshot },
  };
  const { dir } = makeState(t, [record]);
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  assert.equal(summary.calls, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.totalDurationMs, 123);
  assert.equal(summary.outputChars, 45);
  assert.deepEqual(summary.toolCounts, { hub: 1, other: 1, unknown: 1 });
  assert.deepEqual(summary.coverage, {
    callsWithToolCounts: 1,
    callsWithoutToolCounts: 0,
    complete: true,
    callsWithTokens: 0,
    callsWithoutTokens: 1,
    logTruncated: false,
    note: COVERAGE_NOTE,
  });
  assert.deepEqual(summary.byAgent.claude.toolCounts, { hub: 1, other: 1, unknown: 1 });
});

test("the report adds up tokens, says how many calls reported them and ignores malformed ones", (t) => {
  const call = (agent, tokens, more) => ({ at: iso(1000), agent, ms: 1, exitCode: 0, ...(tokens ? { tokens } : {}), ...more });
  const { dir } = makeState(t, [
    call("codex", { v: 1, newInput: 1_200_000, cached: 34_000_000, generated: 56_000 }),
    call("codex", { v: 1, newInput: 34_567, cached: 1, generated: 2 }, { timedOut: true }),
    call("codex", { v: 2, newInput: 9, cached: 9, generated: 9 }),
    call("codex", { v: 1, newInput: 9, cached: -1, generated: 9 }),
    call("codex", { v: 1, newInput: 9, generated: 9 }),
    call("deepseek"),
    call("deepseek", undefined, { refused: "busy" }),
  ]);
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  assert.deepEqual(summary.tokens, { newInput: 1_234_567, cached: 34_000_001, generated: 56_002 });
  assert.deepEqual([summary.coverage.callsWithTokens, summary.coverage.callsWithoutTokens], [2, 4]);
  const text = formatStatsReport(summary);
  assert.match(text, /^Tokens: new input 1,234,567, from cache 34,000,001, output 56,002 \(reported by 2 of 6 calls\)$/m);
  assert.match(text, /^  codex: .* tokens new input 1,234,567, .* \(reported by 2 of 5 calls\) \|/m);
  assert.match(text, /^  deepseek: .* tokens not reported \(0 of 1 calls\) \|/m);
});

test("invalid logged agent names use a fixed safe bucket and signal-terminated calls count as failed", (t) => {
  const { dir } = makeState(t, [
    { at: iso(3000), agent: "example.invalid/private-path", ms: 10, failed: true, exitCode: null, prompt: "SECRET" },
    { at: iso(2000), agent: "codex", ms: 20, exitCode: null, failed: true, signal: "SIGTERM" },
    { at: iso(1000), agent: "claude", ms: 30, exitCode: null, reused: true },
  ]);
  const summary = readCallMetrics({ stateDir: dir, now: NOW });
  assert.deepEqual(Object.keys(summary.byAgent), ["(invalid)", "claude", "codex"]);
  assert.equal(summary.byAgent["(invalid)"].calls, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.completed, 1, "a successful pooled/API record with null exitCode stays completed");
  assert.equal(JSON.stringify(summary).includes("example.invalid"), false);
  assert.equal(JSON.stringify(summary).includes("private-path"), false);
  const text = formatStatsReport(summary);
  assert.equal(text.includes("example.invalid"), false);
  assert.match(text, /\(invalid\): calls 1/);
});

test("a refused log line with valid tokens adds no tokens and does not affect token coverage", (t) => {
  const { dir } = makeState(t, [
    { at: iso(2000), agent: "codex", ms: 0, refused: "busy", tokens: { v: 1, newInput: 50, cached: 10, generated: 5 } },
    { at: iso(1000), agent: "codex", ms: 10, exitCode: 0, tokens: { v: 1, newInput: 20, cached: 4, generated: 2 } },
  ]);
  const summary = readCallMetrics({ stateDir: dir, since: "24h", now: NOW });
  assert.equal(summary.calls, 2);
  assert.equal(summary.refused, 1);
  assert.deepEqual(summary.tokens, { newInput: 20, cached: 4, generated: 2 });
  assert.deepEqual([summary.coverage.callsWithTokens, summary.coverage.callsWithoutTokens], [1, 0]);
  assert.deepEqual(summary.byAgent.codex.tokens, { newInput: 20, cached: 4, generated: 2 });
  assert.deepEqual(
    [summary.byAgent.codex.coverage.callsWithTokens, summary.byAgent.codex.coverage.callsWithoutTokens],
    [1, 0],
  );
});
