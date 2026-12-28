// Observed tool-call and execution statistics from the hub call log.
//
// This reads <stateDir>/logs/calls.jsonl observationally. It never returns prompts, commands,
// working directories, errors, tool arguments or raw records: only versioned counters, token use, agent
// names and explicit coverage metadata. These statistics describe observed helper event streams
// and this execution log, never machine-wide tool usage.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { HARNESS_PATTERN } from "../harness-hub/protocol.js";

export const REPORT_VERSION = 1;
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_CALL_LOG_LINE_BYTES = 64 * 1024;
// Per-agent names come from log lines; cap them so a hostile log cannot grow memory without bound.
// Excess names aggregate under OVERFLOW_AGENT and still contribute to totals.
const MAX_AGENT_BUCKETS = 256;
const OVERFLOW_AGENT = "(other)";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RANGE_PATTERN = /^(\d+)([hd])$/;
const TOOL_NAMES = ["hub", "other", "unknown"];
const TOKEN_NAMES = ["newInput", "cached", "generated"];

export const COVERAGE_NOTE =
  "Observed helper event streams and execution log only, not machine-wide tool usage. " +
  "Tool counts exist only for calls logged with toolCounts v1; legacy or malformed tool counts are counted as missing coverage. " +
  "Unknown means a bare tool name could not be classified safely.";

function invalidRange(value) {
  let shown;
  try {
    shown = JSON.stringify(value);
  } catch {
    shown = String(value);
  }
  if (shown === undefined) shown = String(value);
  return new Error(`Invalid since range ${shown}. Use a positive range such as 1h, 24h, 7d or 30d, or "all".`);
}

/**
 * Turn a fixed relative range into an epoch-millisecond cutoff, or null for "all".
 * Accepted: "all", and positive "<n>h" or "<n>d" ranges (for example 1h, 24h, 7d, 30d).
 */
export function parseSince(value = "all", { now = Date.now() } = {}) {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new Error("now must be a finite epoch time in milliseconds.");
  }
  if (typeof value !== "string") throw invalidRange(value);
  const text = value.trim().toLowerCase();
  if (text === "all") return null;
  const match = RANGE_PATTERN.exec(text);
  if (!match) throw invalidRange(value);
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw invalidRange(value);
  const span = amount * (match[2] === "h" ? HOUR_MS : DAY_MS);
  if (!Number.isFinite(span)) throw invalidRange(value);
  return now - span;
}

function normalizeSince(since, now) {
  if (since === undefined || since === null) return { range: "all", cutoff: null };
  if (typeof since === "string") {
    const range = since.trim().toLowerCase();
    return { range, cutoff: parseSince(range, { now }) };
  }
  if (typeof since === "number") {
    if (!Number.isFinite(since)) throw new Error("since cutoff must be a finite epoch time in milliseconds.");
    return { range: "custom", cutoff: since };
  }
  if (since instanceof Date) {
    const cutoff = since.getTime();
    if (!Number.isFinite(cutoff)) throw new Error("since cutoff must be a finite epoch time in milliseconds.");
    return { range: "custom", cutoff };
  }
  throw new Error('since must be a range string such as "24h" or "all", or an epoch millisecond cutoff.');
}

function defaultStateDir() {
  return process.env.AGENT_HUB_STATE_DIR || resolve(import.meta.dirname, "..", "..");
}

function createAccumulator() {
  return {
    calls: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    timedOut: 0,
    refused: 0,
    totalDurationMs: 0,
    outputChars: 0,
    workerReused: 0,
    hub: 0,
    other: 0,
    unknown: 0,
    callsWithToolCounts: 0,
    callsWithoutToolCounts: 0,
    tokens: { newInput: 0, cached: 0, generated: 0 },
    callsWithTokens: 0,
    callsWithoutTokens: 0,
  };
}

// Outcomes are exclusive: cancelled > timedOut > refused > failed > completed.
// "failed" therefore counts calls that failed without being cancelled, timed out or refused.
export function outcomeOf(entry) {
  if (entry.cancelled === true) return "cancelled";
  if (entry.timedOut === true) return "timedOut";
  if (entry.refused === true || (typeof entry.refused === "string" && entry.refused.trim() !== "")) return "refused";
  if (entry.failed === true) return "failed";
  if (typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode) && entry.exitCode !== 0) return "failed";
  return "completed";
}

/** The named counts of a version 1 record, or null when it is missing or malformed. */
function validCounts(value, names) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.v !== 1) return null;
  if (!names.every((name) => Number.isSafeInteger(value[name]) && value[name] >= 0)) return null;
  return Object.fromEntries(names.map((name) => [name, value[name]]));
}

function addEntry(accumulator, entry, outcome, counts, tokens) {
  accumulator.calls += 1;
  accumulator[outcome] += 1;
  if (typeof entry.ms === "number" && Number.isFinite(entry.ms) && entry.ms >= 0) {
    accumulator.totalDurationMs += entry.ms;
  }
  if (typeof entry.outputChars === "number" && Number.isFinite(entry.outputChars) && entry.outputChars >= 0) {
    accumulator.outputChars += entry.outputChars;
  }
  if (entry.reused === true) accumulator.workerReused += 1;
  if (counts) {
    for (const name of TOOL_NAMES) accumulator[name] += counts[name];
    accumulator.callsWithToolCounts += 1;
  } else {
    accumulator.callsWithoutToolCounts += 1;
  }
  if (outcome === "refused") return; // it never ran, so it used no tokens and none are missing
  if (tokens) {
    for (const name of TOKEN_NAMES) accumulator.tokens[name] += tokens[name];
    accumulator.callsWithTokens += 1;
  } else {
    accumulator.callsWithoutTokens += 1;
  }
}

function finishAccumulator(accumulator) {
  return {
    calls: accumulator.calls,
    completed: accumulator.completed,
    failed: accumulator.failed,
    cancelled: accumulator.cancelled,
    timedOut: accumulator.timedOut,
    refused: accumulator.refused,
    totalDurationMs: accumulator.totalDurationMs,
    averageDurationMs: accumulator.calls ? Math.round(accumulator.totalDurationMs / accumulator.calls) : 0,
    outputChars: accumulator.outputChars,
    workerReused: accumulator.workerReused,
    toolCounts: {
      hub: accumulator.hub,
      other: accumulator.other,
      unknown: accumulator.unknown,
    },
    tokens: { ...accumulator.tokens },
    coverage: {
      callsWithToolCounts: accumulator.callsWithToolCounts,
      callsWithoutToolCounts: accumulator.callsWithoutToolCounts,
      complete: accumulator.calls > 0 && accumulator.callsWithoutToolCounts === 0,
      callsWithTokens: accumulator.callsWithTokens,
      callsWithoutTokens: accumulator.callsWithoutTokens,
    },
  };
}

const INVALID_AGENT_BUCKET = "(invalid)";

function agentNameOf(entry) {
  if (typeof entry.agent !== "string") return null;
  const cleaned = entry.agent.trim();
  if (!cleaned) return null;
  return HARNESS_PATTERN.test(cleaned) ? cleaned : INVALID_AGENT_BUCKET;
}

function timeOf(entry) {
  if (typeof entry.at === "number") return Number.isFinite(entry.at) ? entry.at : null;
  if (typeof entry.at !== "string" || !entry.at.trim()) return null;
  const parsed = Date.parse(entry.at);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The end of a log as { buffer, truncated, skipPartialFirst }: the first line may be cut. Empty when the file is missing. */
export function readLogTail(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, "r");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { buffer: Buffer.alloc(0), truncated: false, skipPartialFirst: false };
    }
    throw new Error(`Could not read call log: ${err?.message ?? err}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Could not read call log: path is not a regular file.");
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count <= 0) break;
      read += count;
    }
    let skipPartialFirst = false;
    if (start > 0) {
      const before = Buffer.allocUnsafe(1);
      const count = readSync(fd, before, 0, 1, start - 1);
      skipPartialFirst = !(count === 1 && before[0] === 0x0a);
    }
    return { buffer: buffer.subarray(0, read), truncated: start > 0, skipPartialFirst };
  } finally {
    closeSync(fd);
  }
}

function forEachLine(buffer, skipPartialFirst, onLine) {
  let position = 0;
  if (skipPartialFirst) {
    const newline = buffer.indexOf(0x0a);
    if (newline === -1) return;
    position = newline + 1;
  }
  while (position < buffer.length) {
    let end = buffer.indexOf(0x0a, position);
    if (end === -1) end = buffer.length;
    let lineEnd = end;
    if (lineEnd > position && buffer[lineEnd - 1] === 0x0d) lineEnd -= 1;
    const length = lineEnd - position;
    if (length > 0 && length <= MAX_CALL_LOG_LINE_BYTES) {
      onLine(buffer.toString("utf8", position, lineEnd));
    }
    if (end === buffer.length) break;
    position = end + 1;
  }
}

/**
 * Summarize observed execution and tool counts for a time range.
 *
 * `since` may be a range string ("1h", "24h", "7d", "30d", "all"), a numeric epoch-ms cutoff,
 * null/undefined for all time, or a Date cutoff. `maxBytes` bounds how much of the tail of the
 * log is read; older lines are ignored and reported as truncated coverage.
 */
export function readCallMetrics(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("readCallMetrics expects an options object.");
  }
  const { stateDir = defaultStateDir(), since, now = Date.now(), maxBytes = DEFAULT_MAX_BYTES } = options;
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new Error("now must be a finite epoch time in milliseconds.");
  }
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new Error("stateDir must be a non-empty directory path.");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("maxBytes must be a non-negative integer.");
  }
  const { range, cutoff } = normalizeSince(since, now);
  const logPath = join(stateDir, "logs", "calls.jsonl");
  const tail = readLogTail(logPath, maxBytes);
  const total = createAccumulator();
  const agents = new Map();

  const accumulatorFor = (name) => {
    let accumulator = agents.get(name);
    if (accumulator) return accumulator;
    if (agents.size < MAX_AGENT_BUCKETS - 1) {
      accumulator = createAccumulator();
      agents.set(name, accumulator);
      return accumulator;
    }
    accumulator = agents.get(OVERFLOW_AGENT);
    if (!accumulator) {
      accumulator = createAccumulator();
      agents.set(OVERFLOW_AGENT, accumulator);
    }
    return accumulator;
  };

  forEachLine(tail.buffer, tail.skipPartialFirst, (line) => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const agent = agentNameOf(entry);
    if (!agent) return;
    const at = timeOf(entry);
    if (at === null) return;
    if (cutoff !== null && at < cutoff) return;
    const outcome = outcomeOf(entry);
    const counts = validCounts(entry.toolCounts, TOOL_NAMES);
    const tokens = validCounts(entry.tokens, TOKEN_NAMES);
    addEntry(total, entry, outcome, counts, tokens);
    addEntry(accumulatorFor(agent), entry, outcome, counts, tokens);
  });

  const base = finishAccumulator(total);
  const note = tail.truncated
    ? `${COVERAGE_NOTE} The log read was capped at the last ${maxBytes} bytes, so older calls are excluded.`
    : COVERAGE_NOTE;
  const byAgent = Object.fromEntries(
    [...agents.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, accumulator]) => [name, finishAccumulator(accumulator)]),
  );

  return {
    v: REPORT_VERSION,
    range,
    cutoff,
    ...base,
    coverage: {
      ...base.coverage,
      logTruncated: tail.truncated,
      note,
    },
    byAgent,
  };
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function coverageText(coverage, calls) {
  if (calls === 0) return "no calls in range";
  const withCounts = number(coverage?.callsWithToolCounts);
  const missing = number(coverage?.callsWithoutToolCounts);
  if (missing > 0) {
    return `${withCounts} of ${calls} calls have tool counts; ${missing} missing (incomplete coverage — legacy records may lack tool counts)`;
  }
  return `${withCounts} of ${calls} calls have tool counts; 0 missing (complete for the included calls)`;
}

function tokensText({ tokens, coverage } = {}) {
  const reported = number(coverage?.callsWithTokens);
  const ran = reported + number(coverage?.callsWithoutTokens);
  if (!reported) return `not reported (0 of ${ran} calls)`;
  const [newInput, cached, generated] = TOKEN_NAMES.map((name) => number(tokens?.[name]).toLocaleString("en-US"));
  return `new input ${newInput}, from cache ${cached}, output ${generated} (reported by ${reported} of ${ran} calls)`;
}

/** Render a deterministic, human-readable report from a readCallMetrics summary. */
export function formatStatsReport(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    throw new TypeError("formatStatsReport expects a summary object.");
  }
  const calls = number(summary.calls);
  const tools = summary.toolCounts ?? {};
  const coverage = summary.coverage ?? {};
  const range = typeof summary.range === "string" && summary.range ? summary.range : "all";
  let rangeText = range;
  if (range === "custom" && Number.isFinite(summary.cutoff)) {
    const date = new Date(summary.cutoff);
    if (Number.isFinite(date.getTime())) rangeText = `${range}; since ${date.toISOString()}`;
  }
  const lines = [
    `Agent Hub observed statistics (range: ${rangeText})`,
    `Scope: ${typeof coverage.note === "string" && coverage.note ? coverage.note : COVERAGE_NOTE}`,
  ];
  if (coverage.logTruncated === true) {
    lines.push("Log read: truncated to the newest bytes; older calls are not included.");
  }
  lines.push(
    `Tool count coverage: ${coverageText(coverage, calls)}.`,
    `Tools (observed): hub ${number(tools.hub)} | other ${number(tools.other)} | unknown ${number(tools.unknown)}`,
    `Calls: ${calls} total | completed ${number(summary.completed)} | failed ${number(summary.failed)} | timedOut ${number(summary.timedOut)} | cancelled ${number(summary.cancelled)} | refused ${number(summary.refused)}`,
    `Duration: ${number(summary.totalDurationMs)} ms total | ${number(summary.averageDurationMs)} ms average`,
    `Output: ${number(summary.outputChars)} chars | worker reuse: ${number(summary.workerReused)}`,
    `Tokens: ${tokensText(summary)}`,
  );
  const entries = Object.entries(
    summary.byAgent && typeof summary.byAgent === "object" && !Array.isArray(summary.byAgent) ? summary.byAgent : {},
  ).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (!entries.length) {
    lines.push("By agent: none");
    return lines.join("\n");
  }
  lines.push("By agent:");
  for (const [rawName, agent] of entries) {
    if (!agent || typeof agent !== "object") continue;
    const rawLabel = String(rawName);
    const name = rawLabel === OVERFLOW_AGENT || rawLabel === INVALID_AGENT_BUCKET || HARNESS_PATTERN.test(rawLabel)
      ? rawLabel
      : INVALID_AGENT_BUCKET;
    const agentCalls = number(agent.calls);
    const agentTools = agent.toolCounts ?? {};
    const agentCoverage = agent.coverage ?? {};
    lines.push(
      `  ${name}: calls ${agentCalls} | completed ${number(agent.completed)} | failed ${number(agent.failed)} | ` +
      `timedOut ${number(agent.timedOut)} | cancelled ${number(agent.cancelled)} | refused ${number(agent.refused)} | ` +
      `duration ${number(agent.totalDurationMs)} ms (${number(agent.averageDurationMs)} ms avg) | ` +
      `output ${number(agent.outputChars)} chars | worker reuse ${number(agent.workerReused)} | ` +
      `tokens ${tokensText(agent)} | ` +
      `tools hub ${number(agentTools.hub)}, other ${number(agentTools.other)}, unknown ${number(agentTools.unknown)} | ` +
      `tool coverage ${coverageText(agentCoverage, agentCalls)}.`,
    );
  }
  return lines.join("\n");
}
