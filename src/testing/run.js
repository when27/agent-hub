// Runs the targets of a plan with their own test programs and turns every outcome into facts: a green result needs a complete
// report, a clean exit and at least one executed test.
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { programFile } from "../executable-lookup.js";
import { maskKeys } from "../progress.js";
import { commandEnvironment, runSupervised } from "../supervised-process.js";
import * as cargo from "./cargo/index.js";
import * as node from "./node/index.js";

const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const MAX_STREAM_CHARS = 8 * 1024 * 1024;
const TAIL_CHARS = 2000;
const NO_COUNTS = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 };
// The worst outcome of the parts is the outcome of the run.
const SEVERITY = ["passed", "incomplete", "failed", "unsupported", "error", "timeout", "cancelled"];

/** Files of one Node.js package run together; every Cargo package runs by itself, so that each keeps its own result. */
function groupTargets(targets) {
  const parts = new Map();
  for (const target of targets) {
    const key = target.adapter === cargo.id ? `${target.adapter}:${target.cwd}:${target.packageName}` : `${target.adapter}:${target.cwd}`;
    if (!parts.has(key)) parts.set(key, { adapter: target.adapter, cwd: target.cwd, packageName: target.packageName, paths: [] });
    parts.get(key).paths.push(target.path);
  }
  return [...parts.values()];
}

const nothingRan = ({ paths }) => ({ exitCode: null, counts: NO_COUNTS, failures: [], missing: paths, skipped: [], output: "", leftBehind: false, mayStillRun: false });

/** Text from a test: without keys, colours and the long path of the project. */
function clean(text, root) {
  if (typeof text !== "string") return undefined;
  const short = [root, root.replaceAll("\\", "/"), root.replaceAll("\\", "\\\\")]
    .reduce((rest, prefix) => rest.replaceAll(`${prefix}/`, "").replaceAll(`${prefix}\\`, ""), text);
  return maskKeys(stripVTControlCharacters(short)).trim();
}

function readReport(file) {
  try {
    if (fs.statSync(file).size > MAX_REPORT_BYTES) return "";
    return fs.readFileSync(file, "utf8");
  } catch {
    return ""; // never written: parseReport calls that incomplete
  }
}

function outcomeOf({ exitCode, stopped }, report, { missing, empty }) {
  if (stopped) return { status: stopped, reason: stopped === "timeout" ? "time_limit" : "cancelled" };
  if (report.buildFailed) return { status: "error", reason: "build_failed" };
  if (report.failures.length || report.counts.failed || report.counts.setupFailed) return { status: "failed" };
  if (exitCode !== 0) return { status: "error", reason: "runner_exit" };
  if (!report.isComplete) return { status: "incomplete", reason: "report_invalid" };
  if (missing.length) return { status: "incomplete", reason: "missing_targets" };
  return report.counts.passed && !empty.length ? { status: "passed" } : { status: "incomplete", reason: "no_tests_executed" };
}

/**
 * Runs one part: { status, reason, exitCode, counts, failures, missing, skipped, output, leftBehind, mayStillRun, watchedRan }. Never throws
 * for what a test does. `missing` are files without any result, `skipped` those that chose to run nothing here.
 */
async function runPart(part, { root, jobs, signal, timeoutMs, watch }) {
  const cwd = join(root, part.cwd);
  const isNode = part.adapter === node.id;
  const folder = isNode ? fs.mkdtempSync(join(os.tmpdir(), "agent-hub-tests-")) : null;
  const streams = { stdout: "", stderr: "" };
  let isCut = false;
  const onText = (name, text) => {
    isCut ||= name === "stdout" && streams[name].length + text.length > MAX_STREAM_CHARS;
    streams[name] = (streams[name] + text).slice(-MAX_STREAM_CHARS);
  };
  try {
    const paths = part.paths.map((path) => (part.cwd ? path.slice(part.cwd.length + 1) : path));
    const reportFile = isNode && join(folder, "report.jsonl");
    const { command, args } = isNode
      ? node.buildInvocation({ cwd, paths, jobs, reportFile })
      : cargo.buildInvocation({ workspace: { dir: part.cwd }, packageName: part.packageName, jobs });
    let program;
    try {
      program = programFile(command, commandEnvironment());
    } catch {
      return { ...nothingRan(part), status: "unsupported", reason: "runner_missing", output: `${command} was not found on this computer.` };
    }
    let ending;
    try {
      ending = await runSupervised(program, args, { cwd, signal, timeoutMs, onText });
    } catch (error) {
      return { ...nothingRan(part), status: "error", reason: "start_failed", output: error.message };
    }
    const report = isNode
      ? node.parseReport(readReport(reportFile), { cwd, paths, watch })
      : cargo.parseReport({ ...streams, watch });
    if (!isNode && isCut) report.isComplete = false; // the report is the output, and its start is gone
    const reports = report.targets ?? [];
    const missing = isNode ? paths.filter((path) => !reports.some((target) => target.path === path)) : [];
    const idle = reports.filter(({ executed, failed }) => !executed && !failed);
    const empty = idle.filter(({ skipped }) => !skipped).map(({ path }) => path);
    const outcome = outcomeOf(ending, report, { missing, empty });
    const inProject = (path) => (path && part.cwd ? `${part.cwd}/${path}` : path);
    return {
      ...outcome,
      exitCode: ending.exitCode,
      counts: report.counts,
      failures: report.failures.map((failure) => ({
        ...failure,
        test: clean(failure.test, root), path: inProject(failure.path),
        message: clean(failure.message, root), expected: clean(failure.expected, root), actual: clean(failure.actual, root),
      })),
      missing: [...missing, ...empty].map(inProject),
      skipped: idle.filter(({ skipped }) => skipped).map(({ path }) => inProject(path)),
      // The program's own words, only where the report does not already say what went wrong.
      output: ["passed", "failed"].includes(outcome.status) ? "" : clean(report.buildError ?? `${streams.stdout}\n${streams.stderr}`, root).slice(-TAIL_CHARS),
      leftBehind: ending.leftBehind,
      mayStillRun: ending.mayStillRun,
      watchedRan: report.watchedRan,
    };
  } finally {
    if (folder) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Runs the parts one after the other within one time limit: { status, reason, counts, failures, parts }. `watch`: see the adapters. */
export async function runTargets(targets, { root, jobs, signal, timeoutMs, watch, onPart = () => {} }) {
  const deadline = performance.now() + timeoutMs;
  const parts = [];
  for (const part of groupTargets(targets)) {
    onPart(part);
    const started = performance.now();
    const left = deadline - started;
    const result = signal?.aborted || left <= 0
      ? { status: signal?.aborted ? "cancelled" : "timeout", reason: "not_started", ...nothingRan(part) }
      : await runPart(part, { root, jobs, signal, timeoutMs: left, watch });
    parts.push({ ...part, ...result, durationMs: Math.round(performance.now() - started) });
  }
  const worst = parts.reduce((a, b) => (SEVERITY.indexOf(b.status) > SEVERITY.indexOf(a.status) ? b : a));
  return {
    status: worst.status,
    reason: worst.reason,
    counts: Object.fromEntries(Object.keys(NO_COUNTS).map((name) => [name, parts.reduce((sum, { counts }) => sum + counts[name], 0)])),
    failures: parts.flatMap(({ failures }, part) => failures.map((failure) => ({ ...failure, part }))),
    parts: parts.map(({ failures, ...part }) => part),
  };
}
