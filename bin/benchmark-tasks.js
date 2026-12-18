#!/usr/bin/env node
// Compare whole tasks with and without the hub's lookup tools.
//   node bin/benchmark-tasks.js                 free checks, then the paid run count
//   node bin/benchmark-tasks.js --run [options] also asks DeepSeek twice per task and repeat
// It works in temporary folders outside the repository and never changes the working tree.
// Work folders come from a frozen commit (--commit REF), get a Git repository and a copy of node_modules,
// and each helper gets its own temp folder. Judging happens in a separate clean folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { DEFAULT_HELPER_TOOLS, HUB_ROOT, helperSettings, hubEnv, loadConfig } from "../src/config.js";
import { overlaps } from "../src/locks.js";
import { createProjectIndex, indexDatabasePath } from "../src/project-index.js";
import { buildArgs, effortFor, helperEnvVars, promptNoteFor, routedAgent, run, stdinFor } from "../src/runner.js";
import { workspaceLookupGuide } from "../src/skill-context.js";

const ROOT = HUB_ROOT;
const TASKS_FILE = path.join(ROOT, "bin", "benchmark-tasks.json");
const HEADLESS_PATCH = path.join(ROOT, "dsh", "headless.patch.yml");
const HEADLESS_PATCH_ARG = "{hubRoot}/dsh/headless.patch.yml";
const LEAN_PATCH = path.join(ROOT, "dsh", "lean.patch.yml");
const LEAN_PATCH_ARG = "{hubRoot}/dsh/lean.patch.yml";
export const FIXTURE_COMMIT = "b829ba68be23cf6c7b982dec63ebcaa3d85b0f8c";
const TASK_TIMEOUT_MS = 10 * 60 * 1000;
const TEST_TIMEOUT_MS = 3 * 60 * 1000;
const USAGE = "Usage: node bin/benchmark-tasks.js [--run] [--repeats N] [--effort LEVEL] [--alibaba] [--commit REF] " +
  "[--only id,id] [--ways plain,all,few,lean,tips] [--parallel N]";
export const WAYS = ["plain", "all", "few", "lean", "tips"];
const WAY_SETTINGS = {
  all: { helperTools: "all" },
  few: { helperTools: [...DEFAULT_HELPER_TOOLS] },
  lean: { helperTools: [...DEFAULT_HELPER_TOOLS] },
  tips: { helperTools: [...DEFAULT_HELPER_TOOLS] },
};

// --- Git and filesystem helpers ---

// Git understands this name on every system; os.devNull is \\.\nul on Windows, which git cannot open.
const GIT_NULL_FILE = "/dev/null";

function gitEnvironment(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: GIT_NULL_FILE,
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

/** Run git in a folder with an isolated environment. */
export function runGit(folder, args, { env = {} } = {}) {
  return execFileSync("git", ["-C", folder, ...args], {
    cwd: path.dirname(process.execPath), // Windows looks for git.exe in the current folder first
    env: gitEnvironment(env),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

export function resolveCommit(ref, folder = ROOT) {
  try {
    const commit = runGit(folder, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
      env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" },
    }).trim();
    if (!commit) throw new Error("empty commit");
    return commit;
  } catch {
    throw new Error(`Cannot find commit ${ref}. A shallow clone may not contain it; pass --commit HEAD.`);
  }
}

function makeWritable(target) {
  try {
    fs.chmodSync(target, 0o777);
  } catch {
    // Best effort on platforms without a write bit.
  }
}

function removeLink(fullPath) {
  try {
    fs.unlinkSync(fullPath);
  } catch {
    try {
      fs.rmdirSync(fullPath);
    } catch {
      makeWritable(fullPath);
      try {
        fs.unlinkSync(fullPath);
      } catch {
        fs.rmdirSync(fullPath);
      }
    }
  }
}

function removeFile(fullPath) {
  try {
    fs.unlinkSync(fullPath);
  } catch {
    makeWritable(fullPath);
    fs.unlinkSync(fullPath);
  }
}

/** Remove a file, link or folder tree without following links; clears read-only files on Windows. */
export function removeEntry(target) {
  let isLink = false;
  try {
    // lstat can report a Windows junction as a directory, so ask the parent folder entry first.
    const entry = fs.readdirSync(path.dirname(target), { withFileTypes: true })
      .find(item => item.name === path.basename(target));
    if (entry) isLink = entry.isSymbolicLink();
  } catch {
    // Fall back to lstat when the parent cannot be read.
  }
  if (isLink) {
    // A junction can still exist after its target is gone, when lstat fails.
    removeLink(target);
    return;
  }
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    removeLink(target);
  } else if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      removeEntry(path.join(target, entry.name));
    }
    try {
      fs.rmdirSync(target);
    } catch {
      makeWritable(target);
      fs.rmdirSync(target);
    }
  } else {
    removeFile(target);
  }
}

function emptyFolder(folder) {
  removeEntry(folder);
  fs.mkdirSync(folder, { recursive: true });
}

function setSameMtime(root, time) {
  const stamp = new Date(time);
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) fs.utimesSync(full, stamp, stamp);
    }
  };
  walk(root);
}

function taskPath(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty relative path`);
  const normalized = value.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) ||
      normalized.split("/").includes("..")) {
    throw new Error(`${label} must stay inside the work folder`);
  }
  return normalized;
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// --- Event parsing ---

function parseInput(input) {
  if (input && typeof input === "object") return input;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Unparsable input stays a string.
    }
  }
  return input;
}

function inputText(input) {
  if (typeof input === "string") return input;
  if (input === undefined || input === null) return "";
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function normalizePathText(value) {
  return String(value).toLowerCase().replace(/\\+/g, "/").replace(/\/+/g, "/");
}

function commandOf(input) {
  const value = parseInput(input);
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.command === "string") return value.command;
  return "";
}

const TEST_COMMAND = /\bnode(?:\.exe)?\b[^;&|\n]*\s--test(?=\s|$|[;&|)])|(?:^|[;&|(\s/\\])npm(?:\.cmd)?\s+(?:run\s+)?test(?=\s|$|[;&|)])/i;
// Running a test file directly (node src/a.test.js) also runs its tests, and the sandbox does not block it.
const DIRECT_TEST_COMMAND = /\bnode(?:\.exe)?\b(?![^;&|\n]*\s(?:--check|-c)\s)[^;&|\n]*\.(?:test|spec)\.[cm]?[jt]s\b/i;

function runsTests(command) {
  return TEST_COMMAND.test(command) || DIRECT_TEST_COMMAND.test(command);
}
const GIT_COMMAND = /(?:^|[;&|(\s/\\])git(?:\.exe)?(?=\s|$|[;&|)])/i;
const PASS_COUNT = /^[ \t]*(?:ℹ|#)[ \t]*pass[ \t]+(\d+)\b/gim;
const FAIL_COUNT = /^[ \t]*(?:ℹ|#)[ \t]*fail[ \t]+(\d+)\b/gim;
const EXIT_CODE_MARKER = /\[exit code:\s*\d+\]/i;

function lastCount(text, pattern) {
  const copy = new RegExp(pattern.source, pattern.flags);
  let value = null;
  for (const match of String(text ?? "").matchAll(copy)) value = Number(match[1]);
  return value;
}

export function parseTapCounts(text) {
  return { pass: lastCount(text, PASS_COUNT), fail: lastCount(text, FAIL_COUNT) };
}

function testOutcome(resultText) {
  const text = String(resultText ?? "");
  const pass = lastCount(text, PASS_COUNT);
  const fail = lastCount(text, FAIL_COUNT);
  if (pass !== null && fail !== null && pass >= 1 && fail === 0) return "passed";
  if (text.includes("EPERM")) return "blocked";
  if ((fail !== null && fail >= 1) || EXIT_CODE_MARKER.test(text)) return "failed";
  return "unknown";
}

/** Read the dsh event stream: one JSON object per line, broken lines ignored. */
export function parseEvents(stdout, { outsideFolder } = {}) {
  const events = {
    hasFinal: false,
    finalText: null,
    finalReason: null,
    toolCalls: 0,
    toolNames: [],
    requests: 0,
    firstRequestTokens: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    testCalls: [],
    testAttempted: false,
    gitCalls: 0,
    gitFailures: 0,
    readCalls: 0,
    wholeFileReads: 0,
    beforeTest: {
      requests: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
    missingUsage: 0,
    outsideCalls: 0,
  };
  const resultsByCall = new Map();
  const testEntriesByCall = new Map();
  const gitCallIds = new Set();
  const gitFailuresCounted = new Set();
  const normalizedOutside = outsideFolder ? normalizePathText(outsideFolder) : "";
  let beforeTestOpen = true;
  let awaitingTestStepEnd = false;
  let firstTestSeen = false;

  const applyTestResult = (callId, resultText) => {
    const entries = testEntriesByCall.get(callId);
    if (!entries) return;
    for (const entry of entries) entry.outcome = testOutcome(resultText);
  };
  const checkGitFailure = (callId, resultText) => {
    if (!gitCallIds.has(callId) || gitFailuresCounted.has(callId)) return;
    if (/fatal:|not a git repository/i.test(String(resultText ?? ""))) {
      events.gitFailures += 1;
      gitFailuresCounted.add(callId);
    }
  };

  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    if (event.type === "status" && event.phase === "step_end") {
      const first = events.requests === 0;
      events.requests += 1;
      const hasUsage = Boolean(event.usage) && typeof event.usage === "object" && !Array.isArray(event.usage);
      if (!hasUsage) events.missingUsage += 1;
      const usage = hasUsage ? event.usage : {};
      const input = numberOrZero(usage.inputTokens);
      const cached = numberOrZero(usage.cacheReadTokens);
      const output = numberOrZero(usage.outputTokens);
      if (first) events.firstRequestTokens = input + cached;
      events.inputTokens += input;
      events.cachedTokens += cached;
      events.outputTokens += output;
      const totalValue = Number(usage.totalTokens);
      const total = Number.isFinite(totalValue) && totalValue >= 0 ? totalValue : input + cached + output;
      events.totalTokens += total;
      if (beforeTestOpen) {
        events.beforeTest.requests += 1;
        events.beforeTest.inputTokens += input;
        events.beforeTest.cachedTokens += cached;
        events.beforeTest.outputTokens += output;
        events.beforeTest.totalTokens += total;
        if (awaitingTestStepEnd) {
          beforeTestOpen = false;
          awaitingTestStepEnd = false;
        }
      }
    } else if (event.type === "tool_call" && typeof event.tool === "string") {
      events.toolCalls += 1;
      events.toolNames.push(event.tool);
      const callId = typeof event.callId === "string" ? event.callId : null;
      const parsed = parseInput(event.input);
      if (normalizedOutside && normalizePathText(inputText(event.input)).includes(normalizedOutside)) {
        events.outsideCalls += 1;
      }
      const command = commandOf(event.input);
      if ((event.tool === "pwsh" || event.tool === "bash") && runsTests(command)) {
        const entry = { callId, tool: event.tool, command, outcome: "unknown" };
        events.testCalls.push(entry);
        if (callId !== null) {
          const list = testEntriesByCall.get(callId) ?? [];
          list.push(entry);
          testEntriesByCall.set(callId, list);
          if (resultsByCall.has(callId)) entry.outcome = testOutcome(resultsByCall.get(callId));
        }
        if (!firstTestSeen) {
          firstTestSeen = true;
          awaitingTestStepEnd = true;
        }
        events.testAttempted = true;
      }
      if ((event.tool === "pwsh" || event.tool === "bash") && GIT_COMMAND.test(command)) {
        events.gitCalls += 1;
        if (callId !== null) {
          gitCallIds.add(callId);
          if (resultsByCall.has(callId)) checkGitFailure(callId, resultsByCall.get(callId));
        }
      }
      if (event.tool === "read") {
        events.readCalls += 1;
        const value = parsed && typeof parsed === "object" ? parsed : null;
        const hasOffset = value !== null && value.offset !== undefined && value.offset !== null && value.offset !== "";
        const hasLimit = value !== null && value.limit !== undefined && value.limit !== null && value.limit !== "";
        if (!hasOffset && !hasLimit) events.wholeFileReads += 1;
      }
    } else if (event.type === "tool_result") {
      const callId = typeof event.callId === "string" ? event.callId : null;
      const resultText = typeof event.result === "string" ? event.result
        : event.result === undefined || event.result === null ? "" : JSON.stringify(event.result);
      if (callId !== null) {
        resultsByCall.set(callId, resultText);
        applyTestResult(callId, resultText);
        checkGitFailure(callId, resultText);
      }
    } else if (event.type === "final") {
      events.hasFinal = true;
      events.finalText = typeof event.text === "string" ? event.text : "";
      events.finalReason = event.reason?.kind ?? null;
    }
  }
  return events;
}

/** Compile a reading task's answer expressions, or throw when one is invalid. */
function compileAnswer(task) {
  if (!task || !Array.isArray(task.answer) || !task.answer.length) {
    throw new Error("reading task needs a non-empty answer list");
  }
  return task.answer.map((expression) => {
    if (typeof expression !== "string" || !expression) {
      throw new Error("answer expressions must be non-empty strings");
    }
    try {
      return new RegExp(expression, "i");
    } catch (error) {
      throw new Error(`invalid answer expression ${JSON.stringify(expression)}: ${error.message}`);
    }
  });
}

/** True when every answer expression matches the final text (case-insensitive). */
export function judgeAnswer(task, text) {
  const final = String(text ?? "");
  return compileAnswer(task).every(expression => expression.test(final));
}

/** Plant one bug in a work folder; the find text must occur exactly once. */
export function plantBug(root, bug) {
  if (!bug || typeof bug !== "object" || Array.isArray(bug)) throw new Error("bug must be an object");
  if (typeof bug.path !== "string" || typeof bug.find !== "string" || typeof bug.replace !== "string") {
    throw new Error("bug needs path, find and replace strings");
  }
  if (!bug.find) throw new Error("bug find text must not be empty");
  const relPath = taskPath(bug.path, "bug.path");
  const filePath = path.resolve(root, ...relPath.split("/"));
  const text = fs.readFileSync(filePath, "utf8");
  const first = text.indexOf(bug.find);
  if (first === -1) throw new Error(`bug find text in ${relPath} was not found (expected exactly once)`);
  if (text.indexOf(bug.find, first + 1) !== -1) {
    throw new Error(`bug find text in ${relPath} occurs more than once (expected exactly once)`);
  }
  fs.writeFileSync(filePath, text.slice(0, first) + bug.replace + text.slice(first + bug.find.length));
  return relPath;
}

/** Average completed runs only; failed runs are left out, timeouts and stopped runs count as wrong. */
export function summarizeRuns(runs) {
  const all = Array.isArray(runs) ? runs : [];
  const completed = all.filter(run => run && run.status !== "failed");
  const right = completed.filter(run => run.right === true).length;
  const average = key => completed.length
    ? completed.reduce((sum, runValue) => sum + numberOrZero(runValue[key]), 0) / completed.length
    : 0;
  return {
    runs: all.length,
    completed: completed.length,
    failed: all.length - completed.length,
    right,
    rightRate: completed.length ? right / completed.length : 0,
    firstRequestTokens: average("firstRequestTokens"),
    totalTokens: average("totalTokens"),
    inputTokens: average("inputTokens"),
    outputTokens: average("outputTokens"),
    toolCalls: average("toolCalls"),
    requests: average("requests"),
    seconds: average("seconds"),
  };
}

/** Keep only (task, repeat) groups where every selected way ran and none failed. */
export function pairedRuns(runs, ways) {
  const pairs = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || !run.way) continue;
    if (ways && !ways.includes(run.way)) continue;
    const key = `${run.task}\0${run.repeat}`;
    const pair = pairs.get(key) ?? {};
    pair[run.way] = run;
    pairs.set(key, pair);
  }
  const kept = [];
  let leftOut = 0;
  for (const pair of pairs.values()) {
    const selected = ways ?? Object.keys(pair);
    if (selected.length && selected.every(way => pair[way] && pair[way].status !== "failed")) {
      kept.push(...selected.map(way => pair[way]));
    } else {
      leftOut += 1;
    }
  }
  return { runs: kept, leftOut };
}

/** Rotate the ways for one job by task index + repeat, so every way takes every position. */
export function rotatedWays(ways, taskIndex, repeat = 0) {
  if (!ways?.length) return [];
  const offset = ((taskIndex + repeat) % ways.length + ways.length) % ways.length;
  return [...ways.slice(offset), ...ways.slice(0, offset)];
}

const BOOTSTRAP_ROUNDS = 5000;
const BOOTSTRAP_SEED = 20261217;
const COMPARE_METRICS = ["totalTokens", "inputTokens", "seconds", "requests"];

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function geometricMean(values) {
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}

function percentile(sorted, fraction) {
  const position = (sorted.length - 1) * fraction;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

function changeRange(ratios, random) {
  if (!ratios.length) return { change: null, low: null, high: null };
  const asPercent = ratio => (ratio - 1) * 100;
  const samples = [];
  for (let round = 0; round < BOOTSTRAP_ROUNDS; round += 1) {
    const picked = Array.from({ length: ratios.length },
      () => ratios[Math.floor(random() * ratios.length)]);
    samples.push(geometricMean(picked));
  }
  samples.sort((a, b) => a - b);
  return {
    change: asPercent(geometricMean(ratios)),
    low: asPercent(percentile(samples, 0.025)),
    high: asPercent(percentile(samples, 0.975)),
  };
}

/**
 * Compare every pair of ways over paired runs. For each task, average the runs of a way,
 * then take the geometric mean of candidate/baseline ratios across tasks. The range comes
 * from resampling tasks with a fixed seed.
 */
export function compareWays(runs, options = {}) {
  const { ways: requestedWays, seed = BOOTSTRAP_SEED } = options;
  const selected = Array.isArray(requestedWays) && requestedWays.length ? [...new Set(requestedWays)] : undefined;
  const paired = pairedRuns(runs, selected);
  const usable = paired.runs.filter(run => run && run.status !== "failed");
  const ways = selected ?? [...new Set(usable.map(run => run.way).filter(Boolean))];
  const random = seededRandom(seed);
  const tasks = [...new Set(usable.map(run => run.task))].sort();
  const averages = new Map(ways.map(way => [way, new Map()]));
  for (const run of usable) {
    const forTask = averages.get(run.way);
    if (!forTask) continue;
    const entry = forTask.get(run.task) ?? {
      count: 0,
      ...Object.fromEntries(COMPARE_METRICS.map(metric => [metric, 0])),
    };
    entry.count += 1;
    for (const metric of COMPARE_METRICS) entry[metric] += numberOrZero(run[metric]);
    forTask.set(run.task, entry);
  }
  const rightRate = way => {
    const list = usable.filter(run => run.way === way);
    return list.length ? list.filter(run => run.right === true).length / list.length : null;
  };
  const comparisons = [];
  for (let i = 0; i < ways.length; i += 1) {
    for (let j = i + 1; j < ways.length; j += 1) {
      const baseline = ways[i];
      const candidate = ways[j];
      const comparison = {
        candidate,
        baseline,
        label: `${candidate} vs ${baseline}`,
        rightPoints: null,
      };
      for (const metric of COMPARE_METRICS) {
        const ratios = [];
        for (const task of tasks) {
          const candidateTask = averages.get(candidate)?.get(task);
          const baselineTask = averages.get(baseline)?.get(task);
          if (!candidateTask || !baselineTask) continue;
          const candidateAverage = candidateTask[metric] / candidateTask.count;
          const baselineAverage = baselineTask[metric] / baselineTask.count;
          if (candidateAverage > 0 && baselineAverage > 0) ratios.push(candidateAverage / baselineAverage);
        }
        comparison[metric] = changeRange(ratios, random);
      }
      const candidateRight = rightRate(candidate);
      const baselineRight = rightRate(baseline);
      comparison.rightPoints = candidateRight === null || baselineRight === null
        ? null : (candidateRight - baselineRight) * 100;
      comparisons.push(comparison);
    }
  }
  return comparisons;
}

/** Lookup tool calls outside the allowed list, ignoring get_skills. */
export function unexpectedLookupTools(toolNames, allowedTools) {
  const allowed = new Set(allowedTools);
  return (Array.isArray(toolNames) ? toolNames : []).flatMap(name => {
    if (typeof name !== "string" || !name.startsWith("mcp__agent-hub__")) return [];
    const tool = name.slice("mcp__agent-hub__".length);
    return tool === "get_skills" || allowed.has(tool) ? [] : [name];
  });
}

/** The credentials-only DSH patch, made from the shipped headless patch without its MCP server entry. */
export function credentialsOnlyPatch(text = fs.readFileSync(HEADLESS_PATCH, "utf8")) {
  const parsed = YAML.parse(text, { logLevel: "silent" });
  if (!Array.isArray(parsed)) throw new Error("the headless patch must be a YAML list");
  const kept = parsed.filter(item => !(Array.isArray(item?.insert) &&
    item.insert.some(entry => entry?.id === "mcp-agent-hub-skills" ||
      entry?.name === "@deepseek-ai/dsh-mcp-client")));
  return YAML.stringify(kept);
}

/** True when a repository file belongs in a work folder. */
export function isWorkFile(relPath) {
  if (relPath === ".git" || relPath.startsWith(".git/")) return false;
  // src/advanced-search.test.js reads this script; without it a helper sees a failure that is not its bug.
  if (relPath === "bin/benchmark-relevance.js") return true;
  if (relPath.startsWith("bin/benchmark-")) return false;
  return true;
}

/** Files that go into a work folder, read from the exported fixture. */
export function listWorkFiles(root) {
  const files = [];
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!isWorkFile(relPath)) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full, relPath);
      else if (entry.isFile()) files.push(relPath);
    }
  };
  walk(root, "");
  return files.sort();
}

/** Copy the work files into a fresh folder and return their original bytes. */
function createWorkFolder(root, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const originals = new Map();
  for (const relPath of listWorkFiles(root)) {
    const source = path.join(root, ...relPath.split("/"));
    const data = fs.readFileSync(source);
    writeOriginal(destination, relPath, data);
    originals.set(relPath, data);
  }
  return originals;
}

/** Export a commit once into a fixture folder with a temporary Git index. */
export function exportFixture(commit, destination, indexPath) {
  removeEntry(destination);
  fs.mkdirSync(destination, { recursive: true });
  const env = { GIT_INDEX_FILE: indexPath };
  runGit(ROOT, ["read-tree", commit], { env });
  const prefix = destination.replaceAll("\\", "/").replace(/\/?$/, "/");
  runGit(ROOT, ["-c", "core.autocrlf=false", "checkout-index", "-a", `--prefix=${prefix}`], { env });
  try {
    fs.unlinkSync(indexPath);
  } catch {
    // The temporary index may not exist when read-tree failed before creating it.
  }
}

/** Remove the node_modules link itself, never following it into the repository or packages copy. */
export function removeNodeModulesLink(workRoot) {
  const link = path.join(workRoot, "node_modules");
  let entry;
  try {
    // lstat can report a Windows junction as a directory, so ask the folder entry.
    entry = fs.readdirSync(workRoot, { withFileTypes: true }).find(item => item.name === "node_modules");
  } catch {
    return;
  }
  if (entry?.isSymbolicLink()) removeLink(link);
}

export function linkNodeModules(workRoot, source = path.join(ROOT, "node_modules")) {
  const link = path.join(workRoot, "node_modules");
  if (!fs.existsSync(source)) throw new Error(`node_modules is missing at ${source}`);
  removeNodeModulesLink(workRoot);
  removeEntry(link);
  fs.symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
}

function writeOriginal(workRoot, relPath, data) {
  const target = path.join(workRoot, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  removeEntry(target);
  fs.writeFileSync(target, data);
  return target;
}

/** Remove new files, restore changed or missing original files, keeping unchanged files untouched. */
export function restoreWorkFolder(workRoot, originals) {
  removeNodeModulesLink(workRoot);
  const root = path.resolve(workRoot);
  const prune = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      const relPath = path.relative(root, full).split(path.sep).join("/");
      if (entry.isSymbolicLink()) removeLink(full);
      else if (entry.isDirectory()) {
        prune(full);
        try {
          fs.rmdirSync(full);
        } catch {
          try {
            makeWritable(full);
            fs.rmdirSync(full);
          } catch {
            // Still holds original files.
          }
        }
      } else if (!originals.has(relPath)) removeFile(full);
    }
  };
  prune(root);
  for (const [relPath, data] of originals) {
    const target = path.join(root, ...relPath.split("/"));
    let same;
    try { same = fs.readFileSync(target).equals(data); } catch { same = false; }
    if (!same) writeOriginal(workRoot, relPath, data);
  }
}

export function restoreOriginalFile(workRoot, originals, relPath) {
  const normalized = taskPath(relPath, "test file");
  const data = originals.get(normalized);
  if (!data) throw new Error(`test file ${normalized} was not in the original work folder`);
  writeOriginal(workRoot, normalized, data);
  return normalized;
}

/** Make a work folder a Git repository with one clean commit that includes any planted bug. */
export function prepareRepository(workRoot) {
  const root = path.resolve(workRoot);
  setSameMtime(root, Date.now());
  removeEntry(path.join(root, ".git"));
  runGit(root, ["init", "-q", "-b", "main", "--template="]);
  runGit(root, ["config", "core.autocrlf", "false"]);
  runGit(root, ["config", "core.hooksPath", GIT_NULL_FILE]);
  fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "/node_modules\n");
  runGit(root, ["add", "-A"]);
  runGit(root, [
    "-c", "user.name=Agent Hub Benchmark",
    "-c", "user.email=benchmark@agent-hub.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "-q", "-m", "Import project",
  ]);
}

/** Verify the prepared repository has one commit and a clean status. */
export function verifyRepository(workRoot) {
  const count = Number(runGit(workRoot, ["rev-list", "--count", "HEAD"]).trim());
  if (count !== 1) throw new Error(`The benchmark repository must have one commit, got ${count}.`);
  const status = runGit(workRoot, ["status", "--porcelain"]);
  if (status.trim()) throw new Error(`The benchmark repository is not clean:\n${status.trim()}`);
}

/** Fingerprint relative paths, sizes and mtimes of a folder tree without following links. */
export function fingerprintTree(folder) {
  const rows = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        let stat;
        let target = "";
        try {
          stat = fs.lstatSync(full);
          target = fs.readlinkSync(full);
        } catch {
          continue;
        }
        rows.push(`${relPath}\tlink\t${stat.size}\t${stat.mtimeMs}\t${target}`);
      } else if (entry.isDirectory()) {
        walk(full, relPath);
      } else if (entry.isFile()) {
        let stat;
        try {
          stat = fs.lstatSync(full);
        } catch {
          continue;
        }
        rows.push(`${relPath}\tfile\t${stat.size}\t${stat.mtimeMs}`);
      }
    }
  };
  walk(folder, "");
  rows.sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

/** Give a helper its own TEMP, TMP and TMPDIR, replacing any inherited spelling. */
export function setTempEnv(env, folder) {
  const out = { ...env };
  for (const name of ["TEMP", "TMP", "TMPDIR"]) {
    for (const key of Object.keys(out)) {
      if (key.toUpperCase() === name) delete out[key];
    }
    out[name] = folder;
  }
  return out;
}

function collectRegularFiles(root) {
  const files = new Map();
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, relPath);
        continue;
      }
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      try {
        files.set(relPath, fs.readFileSync(full));
      } catch {
        // A file that vanished during the walk is treated as missing.
      }
    }
  };
  walk(root, "");
  return files;
}

/**
 * Build a clean judge folder from the originals plus the helper's regular files only.
 * Original test files always win over edited ones.
 */
export function prepareJudgeFolder(judgeRoot, workRoot, originals) {
  const judge = path.resolve(judgeRoot);
  removeEntry(judge);
  fs.mkdirSync(judge, { recursive: true });
  for (const [relPath, data] of originals) writeOriginal(judge, relPath, data);
  const changes = collectRegularFiles(workRoot);
  for (const relPath of originals.keys()) {
    if (!changes.has(relPath)) removeEntry(path.join(judge, ...relPath.split("/")));
  }
  for (const [relPath, data] of changes) {
    const original = originals.get(relPath);
    if (!original || !original.equals(data)) writeOriginal(judge, relPath, data);
  }
  for (const [relPath, data] of originals) {
    if (relPath.endsWith(".test.js")) writeOriginal(judge, relPath, data);
  }
  return judge;
}

function testEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_HUB_") || key === "NODE_TEST_CONTEXT") delete env[key];
  }
  return env;
}

/** Run one test file in a work folder, linking node_modules only for the test. */
async function runTestFile(workRoot, relPath, signal, { nodeModulesSource } = {}) {
  const normalized = taskPath(relPath, "test file");
  linkNodeModules(workRoot, nodeModulesSource);
  try {
    const result = await run(process.execPath,
      ["--test", "--test-isolation=none", "--test-reporter=tap", normalized], {
        cwd: workRoot,
        timeoutMs: TEST_TIMEOUT_MS,
        env: testEnvironment(),
        name: "test",
        signal,
      });
    const counts = parseTapCounts(result.stdout);
    return {
      passed: !result.timedOut && result.exitCode === 0,
      timedOut: Boolean(result.timedOut),
      exitCode: result.exitCode,
      pass: counts.pass,
      fail: counts.fail,
    };
  } finally {
    removeNodeModulesLink(workRoot);
  }
}

function validateTask(task, index) {
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    throw new Error(`task ${index + 1} must be an object`);
  }
  if (typeof task.id !== "string" || !task.id.trim()) throw new Error(`task ${index + 1} needs a non-empty id`);
  if (typeof task.prompt !== "string" || !task.prompt.trim()) throw new Error(`task ${task.id} needs a prompt`);
  const hasAnswer = Object.hasOwn(task, "answer");
  const hasBug = Object.hasOwn(task, "bug");
  if (hasAnswer === hasBug) throw new Error(`task ${task.id} needs either answer or bug`);
  if (hasAnswer) {
    compileAnswer(task);
    return;
  }
  if (typeof task.test !== "string" || !task.test.trim()) throw new Error(`task ${task.id} needs a test file`);
  taskPath(task.test, `task ${task.id} test`);
}

function loadTasks(file = TASKS_FILE) {
  const tasks = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(tasks) || !tasks.length) throw new Error("benchmark-tasks.json must hold a non-empty task list");
  const ids = new Set();
  tasks.forEach((task, index) => {
    validateTask(task, index);
    if (ids.has(task.id)) throw new Error(`duplicate task id ${task.id}`);
    ids.add(task.id);
  });
  return tasks;
}

async function checkTasks(tasks, workRoot, originals, signal) {
  const failures = [];
  const cleanPasses = new Map();
  for (const task of tasks) {
    if (signal?.aborted) break;
    if (task.answer) continue;
    try {
      restoreWorkFolder(workRoot, originals);
      plantBug(workRoot, task.bug);
      const bugged = await runTestFile(workRoot, task.test, signal);
      if (bugged.timedOut) throw new Error(`test ${task.test} timed out with the planted bug`);
      if (!(bugged.fail >= 1 && bugged.pass >= 1)) {
        throw new Error(`test ${task.test} did not fail for the planted bug with passing and failing tests ` +
          `(pass ${bugged.pass}, fail ${bugged.fail})`);
      }
      restoreWorkFolder(workRoot, originals);
      const clean = await runTestFile(workRoot, task.test, signal);
      if (clean.timedOut) throw new Error(`test ${task.test} timed out without the bug`);
      if (!(clean.fail === 0 && clean.pass >= 1)) {
        throw new Error(`test ${task.test} failed without the bug ` +
          `(pass ${clean.pass}, fail ${clean.fail}, exit code ${clean.exitCode})`);
      }
      cleanPasses.set(task.id, clean.pass);
    } catch (error) {
      failures.push({ id: task?.id ?? "unknown", message: error.message });
    }
  }
  return { failures, cleanPasses };
}

export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      run: { type: "boolean", default: false },
      alibaba: { type: "boolean", default: false },
      repeats: { type: "string", default: "2" },
      effort: { type: "string", default: "high" },
      only: { type: "string" },
      ways: { type: "string", default: "plain,few,lean,tips" },
      parallel: { type: "string", default: "3" },
      commit: { type: "string" },
    },
  });
  if (!/^\d+$/.test(values.repeats) || Number(values.repeats) < 1) {
    throw new Error("--repeats must be a positive integer");
  }
  const effort = values.effort.trim();
  if (!effort) throw new Error("--effort needs a value");
  let commit = FIXTURE_COMMIT;
  if (values.commit !== undefined) {
    const trimmed = values.commit.trim();
    if (!trimmed) throw new Error("--commit needs a commit reference");
    commit = trimmed;
  }
  let only = null;
  if (values.only !== undefined) {
    const ids = values.only.split(",").map(item => item.trim()).filter(Boolean);
    if (!ids.length) throw new Error("--only needs task ids");
    only = [...new Set(ids)];
  }
  if (!/^\d+$/.test(values.parallel) || Number(values.parallel) < 1 || Number(values.parallel) > 4) {
    throw new Error("--parallel must be an integer from 1 to 4");
  }
  const ways = values.ways.split(",").map(item => item.trim()).filter(Boolean);
  if (ways.length < 2) throw new Error("--ways needs at least two ways");
  if (new Set(ways).size !== ways.length) throw new Error("--ways must not repeat a way");
  const unknownWay = ways.find(way => !WAYS.includes(way));
  if (unknownWay) throw new Error(`--ways has unknown way "${unknownWay}". Choose from: ${WAYS.join(", ")}`);
  return {
    run: values.run,
    alibaba: values.alibaba,
    repeats: Number(values.repeats),
    effort,
    commit,
    only,
    ways,
    parallel: Number(values.parallel),
  };
}

function patchPairIndex(args, matches) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "--patch" && matches(args[i + 1])) return i;
  }
  return -1;
}

function isPatchArgFor(arg, placeholder, absolute) {
  return arg === placeholder || arg === absolute || arg === absolute.replaceAll("\\", "/");
}

/**
 * The DSH args for one way. Throws when the agent args lack the headless or lean patch pair.
 * Only lean and tips keep the lean layer; plain swaps the headless patch for the credentials-only one.
 */
export function wayArgs(agentArgs, way, { credentialsPatchPath } = {}) {
  if (!WAYS.includes(way)) throw new Error(`Unknown way "${way}".`);
  if (!Array.isArray(agentArgs)) throw new Error("agent args must be an array");
  const headlessAt = patchPairIndex(agentArgs, arg => isPatchArgFor(arg, HEADLESS_PATCH_ARG, HEADLESS_PATCH));
  if (headlessAt === -1) throw new Error(`agent.args has no ${HEADLESS_PATCH_ARG} entry`);
  const leanAt = patchPairIndex(agentArgs, arg => isPatchArgFor(arg, LEAN_PATCH_ARG, LEAN_PATCH));
  if (leanAt === -1) throw new Error(`agent.args has no ${LEAN_PATCH_ARG} entry`);
  const args = [...agentArgs];
  if (way === "plain") {
    if (typeof credentialsPatchPath !== "string" || !credentialsPatchPath) {
      throw new Error("the plain way needs a credentials patch path");
    }
    args[headlessAt + 1] = credentialsPatchPath;
  }
  if (way !== "lean" && way !== "tips") args.splice(leanAt, 2);
  return args;
}

/** The prompt for one task in one way; the tips way adds the agent's note right after the preamble. */
export function promptForTask(task, config, { way, guide, agent } = {}) {
  const readOnly = Boolean(task.answer);
  const note = way === "tips" ? promptNoteFor(agent, readOnly) : undefined;
  return [
    config.preamble?.replaceAll("{caller}", "benchmark"),
    note,
    guide,
    "Do not load skills for this task.",
    readOnly ? config.readOnlyNote : undefined,
    task.prompt,
  ].filter(Boolean).join("\n\n");
}

async function refreshIndex(worker) {
  const index = createProjectIndex({ root: worker.workFolder, stateBase: worker.stateDir });
  try {
    const activated = await index.activate(".", { embeddings: true });
    if (activated?.error) throw new Error(`lookup index could not be built: ${activated.error}`);
    if (!fs.existsSync(indexDatabasePath(worker.workFolder, { stateBase: worker.stateDir }))) {
      throw new Error("lookup index was not available for the run with tools");
    }
  } finally {
    await index.close();
  }
}

export function runFailure(outcome, events) {
  if (outcome.timedOut) return { status: "timeout", error: `timed out after ${TASK_TIMEOUT_MS / 1000}s` };
  if (outcome.exitCode !== 0) return { status: "failed", error: `exit code ${outcome.exitCode}` };
  if (!events.hasFinal) return { status: "failed", error: "no final event" };
  if (events.finalReason === "completed") return null;
  const reason = events.finalReason ?? "missing";
  const error = `final reason ${reason}`;
  if (typeof events.finalReason === "string" && /error/i.test(events.finalReason)) {
    return { status: "failed", error };
  }
  return { status: "stopped", error };
}

async function runOne(worker, job, way, context) {
  const { task, repeat } = job;
  const wayContext = context.wayContexts[way] ?? {};
  const withTools = way !== "plain";
  const readOnly = Boolean(task.answer);
  emptyFolder(worker.tmpFolder);
  restoreWorkFolder(worker.workFolder, worker.originals);
  if (task.bug) plantBug(worker.workFolder, task.bug);
  prepareRepository(worker.workFolder);
  linkNodeModules(worker.workFolder, context.packagesDir);
  verifyRepository(worker.workFolder);
  try {
    if (withTools) await refreshIndex(worker);

    const prompt = promptForTask(task, context.config, {
      way,
      guide: wayContext.guide,
      agent: context.agent,
    });
    const callId = randomUUID();
    const env = setTempEnv(hubEnv({
      ...helperEnvVars({
        depth: 0, callId, scope: callId, readOnly, sharedSkills: false, editTokens: [],
        workspaceRoot: withTools ? worker.workFolder : "",
      }),
      AGENT_HUB_STATE_DIR: worker.stateDir,
      ...(withTools ? { AGENT_HUB_CONFIG: wayContext.configPath } : {}),
    }), worker.tmpFolder);
    let runAgent = context.agent;
    runAgent = {
      ...runAgent,
      args: wayArgs(runAgent.args, way, { credentialsPatchPath: context.credentialsPatchPath }),
    };
    const args = buildArgs(runAgent, prompt, undefined, runAgent.model, readOnly, context.effort, env);

    const started = Date.now();
    let outcome;
    try {
      outcome = await run(context.agent.command, args, {
        cwd: worker.workFolder,
        stdin: stdinFor(context.agent, prompt),
        timeoutMs: TASK_TIMEOUT_MS,
        env,
        kind: context.agent.responseFormat,
        name: "deepseek",
        signal: context.signal,
      });
    } catch (error) {
      if (error?.cancelled || context.signal?.aborted) throw error;
      throw new Error(`could not start ${context.agent.command}: ${error.message}`);
    }
    const seconds = (Date.now() - started) / 1000;
    const events = parseEvents(outcome.stdout, { outsideFolder: ROOT });
    if (!withTools) {
      const hubTool = events.toolNames.find(name => name.startsWith("mcp__agent-hub__"));
      if (hubTool) throw new Error(`run without lookup tools called ${hubTool} in task ${task.id}`);
    }
    const record = {
      task: task.id, way, repeat, status: "failed", right: null, error: "",
      answer: events.finalText ?? "",
      getSkillsCalls: events.toolNames.filter(name => name.endsWith("get_skills")).length,
      toolNames: events.toolNames, toolCalls: events.toolCalls,
      requests: events.requests,
      ...(withTools ? {
        lookupToolUsed: events.toolNames.some(name =>
          name.startsWith("mcp__agent-hub__") && !name.endsWith("get_skills")),
      } : {}),
      ...(Array.isArray(WAY_SETTINGS[way]?.helperTools) ? {
        unexpectedTools: unexpectedLookupTools(events.toolNames, WAY_SETTINGS[way].helperTools),
      } : {}),
      inputTokens: events.inputTokens, cachedTokens: events.cachedTokens,
      firstRequestTokens: events.firstRequestTokens,
      outputTokens: events.outputTokens, totalTokens: events.totalTokens, seconds,
      testCalls: events.testCalls,
      testAttempted: events.testAttempted,
      gitCalls: events.gitCalls,
      gitFailures: events.gitFailures,
      readCalls: events.readCalls,
      wholeFileReads: events.wholeFileReads,
      beforeTest: events.beforeTest,
      missingUsage: events.missingUsage,
      outsideCalls: events.outsideCalls,
    };
    const failure = runFailure(outcome, events);
    if (failure) {
      record.status = failure.status;
      if (failure.status === "timeout" || failure.status === "stopped") record.right = false;
      record.error = failure.error;
      return record;
    }
    record.status = "ok";
    if (task.answer) {
      record.right = judgeAnswer(task, events.finalText);
      return record;
    }
    prepareJudgeFolder(worker.judgeFolder, worker.workFolder, worker.originals);
    const testResult = await runTestFile(worker.judgeFolder, task.test, context.signal, {
      nodeModulesSource: context.packagesDir,
    });
    const expectedPass = context.cleanPasses.get(task.id);
    record.right = !testResult.timedOut && testResult.exitCode === 0 &&
      testResult.fail === 0 && testResult.pass === expectedPass;
    if (!record.right) {
      record.error = testResult.timedOut ? "test timed out"
        : `test exit code ${testResult.exitCode} (pass ${testResult.pass} of ${expectedPass}, fail ${testResult.fail})`;
    }
    return record;
  } finally {
    removeNodeModulesLink(worker.workFolder);
  }
}

function saveResults(savePath, runs, options, meta = {}) {
  fs.mkdirSync(path.dirname(savePath), { recursive: true });
  fs.writeFileSync(savePath, JSON.stringify({
    time: new Date().toISOString(),
    commit: meta.commit ?? null,
    model: meta.model ?? null,
    nodeVersion: process.version,
    repeats: options.repeats,
    parallel: options.parallel,
    effort: options.effort,
    alibaba: options.alibaba,
    ways: options.ways,
    packagesChanged: Boolean(meta.packagesChanged),
    runs,
  }, null, 2));
}

function formatPercent(value) {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const rounded = Math.round(value);
  return `${rounded > 0 ? "+" : ""}${rounded}%`;
}

function formatRange(metric) {
  if (metric.change === null) return "n/a";
  return `${formatPercent(metric.change)} (95% range ${formatPercent(metric.low)} to ${formatPercent(metric.high)})`;
}

function printBugReport(runs, tasks, ways) {
  const bugTasks = new Set((Array.isArray(tasks) ? tasks : [])
    .filter(task => task?.bug).map(task => task.id));
  const bugRuns = runs.filter(run => bugTasks.has(run.task));
  if (!bugRuns.length) return;
  console.log("\nBug tasks, up to the request that starts the first test");
  const beforeRuns = bugRuns.map(run => ({
    ...run,
    ...(run.beforeTest ?? {}),
    testAttempted: Boolean(run.testAttempted),
  }));
  for (const way of ways) {
    const list = bugRuns.filter(run => run.way === way);
    if (!list.length) continue;
    const average = key => list.reduce((sum, run) => sum + numberOrZero(run.beforeTest?.[key]), 0) / list.length;
    const tried = list.filter(run => Boolean(run.testAttempted)).length;
    const sawPass = list.filter(run => Array.isArray(run.testCalls) &&
      run.testCalls.some(call => call.outcome === "passed")).length;
    const blocked = list.reduce((sum, run) =>
      sum + (run.testCalls ?? []).filter(call => call.outcome === "blocked").length, 0);
    const gitFailures = list.reduce((sum, run) => sum + numberOrZero(run.gitFailures), 0);
    const whole = list.reduce((sum, run) => sum + numberOrZero(run.wholeFileReads), 0);
    const reads = list.reduce((sum, run) => sum + numberOrZero(run.readCalls), 0);
    const outside = list.filter(run => numberOrZero(run.outsideCalls) > 0).length;
    const missing = list.reduce((sum, run) => sum + numberOrZero(run.missingUsage), 0);
    console.log(`${way}: before-test tokens ${Math.round(average("totalTokens"))}, ` +
      `before-test requests ${average("requests").toFixed(1)}, ` +
      `tried a test ${tried}/${list.length}, saw a pass ${sawPass}/${list.length}, ` +
      `blocked test commands ${blocked}, git failures ${gitFailures}, ` +
      `whole-file reads ${whole}/${reads}, touched real repo ${outside}/${list.length}, ` +
      `missing usage ${missing}`);
  }
  for (const comparison of compareWays(beforeRuns, { ways })) {
    if (comparison.totalTokens.change === null && comparison.requests.change === null) continue;
    console.log(`${comparison.label}: before-test tokens ${formatRange(comparison.totalTokens)}, ` +
      `before-test requests ${formatRange(comparison.requests)}`);
  }
}

function printReport(runs, tasks, options) {
  const ways = options.ways;
  const rows = [];
  for (const task of tasks) {
    const taskRuns = runs.filter(run => run.task === task.id);
    if (!taskRuns.length) continue;
    const paired = pairedRuns(taskRuns, ways);
    for (const way of ways) {
      if (!taskRuns.some(run => run.way === way)) continue;
      const summary = summarizeRuns(paired.runs.filter(run => run.way === way));
      rows.push({
        task: task.id, way,
        right: `${summary.right}/${summary.completed}`,
        "first request tokens": Math.round(summary.firstRequestTokens),
        "avg total tokens": Math.round(summary.totalTokens), "new input tokens": Math.round(summary.inputTokens),
        "output tokens": Math.round(summary.outputTokens), "tool calls": Number(summary.toolCalls.toFixed(1)),
        requests: Number(summary.requests.toFixed(1)),
        seconds: Number(summary.seconds.toFixed(1)), "pairs left out": paired.leftOut,
      });
    }
  }
  if (rows.length) console.table(rows);
  for (const [status, title] of [
    ["failed", "Failed runs (left out of averages):"],
    ["timeout", "Timed out runs (counted as wrong):"],
    ["stopped", "Stopped runs (counted as wrong):"],
  ]) {
    const list = runs.filter(run => run.status === status);
    if (!list.length) continue;
    console.log(`\n${title}`);
    for (const run of list) console.log(`- ${run.task} ${run.way} repeat ${run.repeat + 1}: ${run.error}`);
  }
  const paired = pairedRuns(runs, ways);
  const summaries = Object.fromEntries(ways.map(way =>
    [way, summarizeRuns(paired.runs.filter(run => run.way === way))]));
  console.log("\nSummary over all tasks");
  for (const way of ways) {
    const summary = summaries[way];
    console.log(`${way}: right ${summary.right}/${summary.completed} (${Math.round(summary.rightRate * 100)}%), ` +
      `first request ${Math.round(summary.firstRequestTokens)}, ` +
      `total tokens ${Math.round(summary.totalTokens)}, new input ${Math.round(summary.inputTokens)}, ` +
      `output ${Math.round(summary.outputTokens)}, tool calls ${summary.toolCalls.toFixed(1)}, ` +
      `requests ${summary.requests.toFixed(1)}, ` +
      `seconds ${summary.seconds.toFixed(1)}, ${paired.leftOut} pairs left out`);
  }
  for (const comparison of compareWays(paired.runs, { ways })) {
    const right = comparison.rightPoints === null
      ? "n/a" : `${Math.round(comparison.rightPoints) > 0 ? "+" : ""}${Math.round(comparison.rightPoints)} points`;
    console.log(`${comparison.label}: total tokens ${formatRange(comparison.totalTokens)}, ` +
      `new input tokens ${formatRange(comparison.inputTokens)}, ` +
      `seconds ${formatRange(comparison.seconds)}, ` +
      `requests ${formatRange(comparison.requests)}, right ${right}`);
  }
  printBugReport(paired.runs, tasks, ways);
  console.log(`Options: repeats ${options.repeats}, effort ${options.effort}, alibaba ${options.alibaba}, parallel ${options.parallel}`);
}

export function removeWorkFolder(folder) {
  try {
    removeNodeModulesLink(folder);
  } catch (error) {
    console.error(error.message);
    return false;
  }
  try {
    removeEntry(folder);
  } catch (error) {
    console.error(error.message);
    return false;
  }
  return true;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    return 1;
  }
  let tasks;
  try {
    tasks = loadTasks();
  } catch (error) {
    console.error(`Task check failed: ${error.message}`);
    return 1;
  }
  if (options.only) {
    const known = new Set(tasks.map(task => task.id));
    const unknown = options.only.filter(id => !known.has(id));
    if (unknown.length) {
      console.error(`Unknown task id${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
      console.error(USAGE);
      return 1;
    }
  }
  const selected = options.only ? tasks.filter(task => options.only.includes(task.id)) : tasks;
  const paidRuns = selected.length * options.ways.length * options.repeats;

  let config, agent, effort;
  if (options.run) {
    try {
      config = loadConfig();
      const baseAgent = config.agents?.deepseek;
      if (!baseAgent) throw new Error("agents.config.json has no deepseek agent");
      agent = routedAgent(baseAgent, options.alibaba ? true : undefined);
      effort = effortFor(agent, "deepseek", options.effort);
    } catch (error) {
      console.error(error.message);
      return 1;
    }
  }
  let commit;
  try {
    commit = resolveCommit(options.commit);
  } catch (error) {
    console.error(error.message);
    return 1;
  }

  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-benchmark-tasks-"));
  if (overlaps(tempBase, ROOT)) {
    fs.rmSync(tempBase, { recursive: true, force: true });
    console.error("The temporary folder must be outside the repository.");
    return 1;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const workFolders = [];
  try {
    const fixtureRoot = path.join(tempBase, "fixture");
    exportFixture(commit, fixtureRoot, path.join(tempBase, "fixture.index"));
    const checkWork = path.join(tempBase, "check");
    workFolders.push(checkWork);
    const checkOriginals = createWorkFolder(fixtureRoot, checkWork);
    const { failures, cleanPasses } = await checkTasks(tasks, checkWork, checkOriginals, controller.signal);
    if (removeWorkFolder(checkWork)) workFolders.splice(workFolders.indexOf(checkWork), 1);
    if (controller.signal.aborted) {
      console.error("Interrupted.");
      return 130;
    }
    if (failures.length) {
      for (const failure of failures) console.error(`Task ${failure.id}: ${failure.message}`);
      console.error(`Task check failed: ${failures.length} of ${tasks.length} tasks ${failures.length === 1 ? "is" : "are"} invalid.`);
      return 1;
    }
    console.log(`All ${tasks.length} tasks are valid. --run would start ${paidRuns} paid runs.`);
    if (!options.run) return 0;

    const sourceModules = path.join(ROOT, "node_modules");
    if (!fs.existsSync(sourceModules)) throw new Error("node_modules is missing in the repository");
    const packagesDir = path.join(tempBase, "packages", "node_modules");
    fs.mkdirSync(path.dirname(packagesDir), { recursive: true });
    fs.cpSync(sourceModules, packagesDir, { recursive: true, verbatimSymlinks: true });
    const packagesFingerprint = fingerprintTree(packagesDir);

    const credentialsPatchPath = path.join(tempBase, "credentials.patch.yml");
    fs.writeFileSync(credentialsPatchPath, credentialsOnlyPatch());
    const wayContexts = {};
    for (const way of options.ways) {
      if (way === "plain") continue;
      const wayConfig = WAY_SETTINGS[way];
      const configPath = path.join(tempBase, `config-${way}.json`);
      fs.writeFileSync(configPath, JSON.stringify(wayConfig, null, 2));
      wayContexts[way] = {
        configPath,
        guide: workspaceLookupGuide({ management: false, tools: helperSettings(wayConfig) }),
      };
    }
    const savePath = path.join(ROOT, "local", "bench",
      `tasks-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    const workers = [];
    for (let index = 0; index < options.parallel; index += 1) {
      const workFolder = path.join(tempBase, `work-${index}`);
      const stateDir = path.join(tempBase, `state-${index}`);
      const tmpFolder = path.join(tempBase, `tmp-${index}`);
      const judgeFolder = path.join(tempBase, `judge-${index}`);
      workFolders.push(workFolder);
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(tmpFolder, { recursive: true });
      const originals = createWorkFolder(fixtureRoot, workFolder);
      workers.push({ workFolder, stateDir, originals, tmpFolder, judgeFolder });
    }
    const jobs = [];
    for (let repeat = 0; repeat < options.repeats; repeat += 1) {
      for (let taskIndex = 0; taskIndex < selected.length; taskIndex += 1) {
        jobs.push({ task: selected[taskIndex], taskIndex, repeat });
      }
    }
    const runs = [];
    let nextJob = 0;
    let fatalError = null;
    let completed = 0;
    const meta = { commit, model: agent?.model ?? null, packagesChanged: false };
    const context = {
      config, agent, effort, signal: controller.signal, credentialsPatchPath, wayContexts,
      packagesDir, cleanPasses,
    };
    const workerLoop = async worker => {
      while (!controller.signal.aborted) {
        const job = jobs[nextJob];
        nextJob += 1;
        if (!job) return;
        const ways = rotatedWays(options.ways, job.taskIndex, job.repeat);
        for (const way of ways) {
          try {
            const record = await runOne(worker, job, way, context);
            runs.push(record);
            completed += 1;
            saveResults(savePath, runs, options, meta);
            console.log(`[${completed}/${jobs.length * options.ways.length}] ${record.task} ${record.way} repeat ${record.repeat + 1}: ` +
              `${record.status === "ok" ? (record.right ? "right" : "wrong") : record.status}, ` +
              `${Math.round(record.totalTokens)} tokens, ${record.toolCalls} tool calls, ${record.seconds.toFixed(1)}s`);
          } catch (error) {
            if (error?.cancelled || controller.signal.aborted) return;
            fatalError ??= error;
            controller.abort();
            return;
          }
        }
      }
    };
    await Promise.all(workers.map(workerLoop));
    if (fatalError) throw fatalError;
    if (controller.signal.aborted) {
      console.error("Interrupted.");
      return 130;
    }
    meta.packagesChanged = fingerprintTree(packagesDir) !== packagesFingerprint;
    if (meta.packagesChanged) {
      console.warn("Warning: the packages copy changed during the runs. A helper could write to it, so results may be affected.");
    }
    if (runs.length) {
      saveResults(savePath, runs, options, meta);
      printReport(runs, selected, options);
      console.log(`Saved ${runs.length} runs to ${path.relative(ROOT, savePath)}`);
    }
    return 0;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    let safeToDelete = true;
    for (const folder of workFolders) if (!removeWorkFolder(folder)) safeToDelete = false;
    if (safeToDelete) removeWorkFolder(tempBase);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
